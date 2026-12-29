import http from 'node:http';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { expect, test, type APIRequestContext, type Browser, type Page } from '@playwright/test';
import { Client } from 'pg';
import { FakeDns } from '../../apps/api/test/setup/fake-dns';
import { domainOf, FakeResend, FULL_KEY, recordsOf, signPost, resendEvent } from '../../apps/api/test/setup/fake-resend';
import { FakeSes, refuses, REGION } from '../../apps/api/test/setup/fake-ses';
import { Receiver, verify } from '../../apps/api/test/setup/webhook-receiver';
import { E2E } from '../env';

/**
 * Delivery and Settings of an email database in the browser (hub 5.1, 8.1): from an empty one to a verified domain, through the
 * real server and its worker, with local fakes of the providers' own APIs and of the DNS (e2e/server-fakes.mjs). The last test leaves a
 * picture of each screen in the output directory.
 */

const KEY = generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
const CREDENTIAL = { id: 'AKIAE2ETEST000000001', secret: 'e2eSecretOfNobody0123456789abcdefghijkl' };

const ses = new FakeSes();
const resend = new FakeResend();
const dns = new FakeDns();
const program = new Receiver();
test.beforeAll(async () => {
  await Promise.all([ses.open(E2E.sesPort), resend.start(E2E.resendPort), dns.start(E2E.dnsPort), program.start(E2E.webhookPort)]);
  dns.set('example.com', { SOA: true });
});
test.afterAll(async () => {
  await Promise.all([ses.close(), resend.stop(), dns.stop(), program.stop()]);
});
test.use({ viewport: { width: 1440, height: 900 } });

async function signIn(page: Page) {
  await page.goto('/sign-in');
  await page.getByLabel('Email').fill(E2E.adminEmail);
  await page.getByLabel('Password').fill(E2E.adminPassword);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('heading', { name: 'Projects' })).toBeVisible();
}

type Seeded = { projectId: string; databaseId: string; api: <T = any>(path: string, body?: unknown, method?: string) => Promise<T>; at: (search: string) => string };
async function seed(request: APIRequestContext, name: string): Promise<Seeded> {
  await request.post('/v1/auth/sign-in', { data: { email: E2E.adminEmail, password: E2E.adminPassword } });
  const projectId = (await (await request.post('/v1/projects', { data: { name: `${name} ${Date.now()}` } })).json()).id as string;
  const databaseId = (await (await request.post(`/v1/projects/${projectId}/email-databases`, { data: { name: 'Harbour mail' } })).json()).id as string;
  const api: Seeded['api'] = async (path, body, method = body === undefined ? 'GET' : 'POST') => {
    const response = await request.fetch(`/v1/email-databases/${databaseId}${path}`, { method, ...(body === undefined ? {} : { data: body }) });
    expect(response.ok(), `${path}: ${await response.text()}`).toBe(true);
    return response.json();
  };
  return { projectId, databaseId, api, at: (search) => `/email-databases/${databaseId}?tab=${search}` };
}

/** Somebody invited to the email database alone. */
async function as(browser: Browser, request: APIRequestContext, s: Seeded, role: 'viewer' | 'creator'): Promise<Page> {
  const { token } = await (await request.post(`/v1/email-databases/${s.databaseId}/invitations`, { data: { role } })).json();
  const context = await browser.newContext({ baseURL: E2E.baseUrl, viewport: { width: 1440, height: 900 } });
  expect((await context.request.post(`/v1/invitations/${token}/redeem`, { data: { email: `${role}-${randomUUID()}@example.com`, password: 'a-long-enough-password' } })).status()).toBe(200);
  return context.newPage();
}

/** What SES and public DNS say once somebody has created the records. */
function publish(name: string) {
  const identity = ses.identities.get(name)!;
  Object.assign(identity, { VerifiedForSendingStatus: true, VerificationStatus: 'SUCCESS' });
  identity.DkimAttributes.Status = 'SUCCESS';
  for (const token of identity.DkimAttributes.Tokens as string[]) {
    dns.set(`${token}._domainkey.${name}`, { CNAME: `${token}.${identity.DkimAttributes.SigningHostedZone}` });
    dns.set(`${token}.${identity.DkimAttributes.SigningHostedZone}`, { TXT: [`p=${KEY}`] });
  }
  dns.set(`_dmarc.${name}`, { TXT: ['v=DMARC1; p=none'] });
}

const connect = (s: Seeded, more: object = {}) => s.api('/connections', { name: 'Amazon SES', provider: 'ses', settings: { region: REGION, accessKeyId: CREDENTIAL.id, secretAccessKey: CREDENTIAL.secret }, ...more });
/** A connection that hears its events, with a verified domain and a sender on it. */
async function sending(s: Seeded, domain: string) {
  const connection = await connect(s);
  await s.api(`/connections/${connection.id}/setup-events`, { create: true });
  const added = await s.api('/domains', { connectionId: connection.id, domain });
  publish(domain);
  await new Promise((resolve) => setTimeout(resolve, 5_100));
  expect((await s.api(`/domains/${added.id}/check`, {})).state).toBe('verified');
  const sender = await s.api('/senders', { label: 'Harbour Notes', fromName: 'Harbour Notes', fromAddress: `hello@${domain}`, postalAddress: '1 quai du Port\n13002 Marseille' });
  return { connectionId: connection.id as string, domainId: added.id as string, senderId: sender.id as string };
}

const step = (page: Page) => page.getByTestId('setup-steps').locator('[aria-current="step"]');

test('5.1: somebody who has never seen Inlet goes from an empty email database to receipts through Amazon SES', async ({ page, request }) => {
  test.setTimeout(120_000);
  ses.account = { ...ses.account, ProductionAccessEnabled: false, SendQuota: { Max24HourSend: 200, MaxSendRate: 1, SentLast24Hours: 0 } };
  const s = await seed(request, 'First run');
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await signIn(page);
  await page.goto(`/email-databases/${s.databaseId}`);
  await page.getByRole('tab', { name: 'Delivery' }).click();
  await expect(page.getByText('Not enough mail to judge')).toBeVisible();

  // Step 1. The policy to copy, what each feature needs, and a credential that is wrong at first.
  await expect(step(page)).toContainText('Connect a mail provider');
  await step(page).getByRole('link', { name: 'Connect a provider' }).click();
  await page.getByRole('radio', { name: 'Amazon SES' }).click();
  // Where a credential is made, for whoever never made one, and nothing that is filled in later.
  await expect(page.getByRole('listitem').filter({ hasText: 'Press Create policy, choose JSON' })).toBeVisible();
  await expect(page.getByText('That is the smallest policy that covers everything.')).toBeVisible();
  await expect(page.getByLabel(/Address of the event queue/)).toBeHidden();
  await page.getByRole('button', { name: 'Copy the whole policy' }).click();
  const policy = JSON.parse(await page.evaluate(() => navigator.clipboard.readText()));
  expect(policy.Statement.flatMap((one: { Action: string[] }) => one.Action)).toContain('ses:SendEmail');
  await page.getByLabel('Region').fill('Ireland');
  await page.getByLabel('Access key ID').fill(CREDENTIAL.id);
  await page.getByLabel('Secret access key').fill(CREDENTIAL.secret);
  await expect(page.getByLabel('Secret access key')).toHaveAttribute('type', 'password');
  await page.getByRole('button', { name: 'Connect Amazon SES' }).click();
  await expect(page.getByRole('alert')).toContainText('Region: this is not in the form expected, such as eu-west-1.');
  expect(await page.locator('datalist option').evaluateAll((all) => all.map((one) => `${(one as HTMLOptionElement).value} ${one.textContent}`))).toContain('eu-west-1 Europe (Ireland)');
  await page.getByLabel('Region').fill(REGION);
  await page.getByRole('button', { name: 'Connect Amazon SES' }).click();

  // What the check found, in words, and nothing of the secret.
  const connection = page.getByTestId('connection-page');
  await expect(connection.getByRole('heading', { name: 'Amazon SES', level: 2 })).toBeFocused();
  await expect(connection.getByText(/sandbox/).first()).toBeVisible();
  await expect(connection.getByText('Works, with limits')).toBeVisible();
  await expect(connection.getByText('0 of 200')).toBeVisible();
  expect(await page.content()).not.toContain(CREDENTIAL.secret);

  // Step 2. The names are there before anything is created, with the template for whoever may not create them.
  const connectionId = new URL(page.url()).searchParams.get('open')!;
  await expect(connection.getByText('They do not arrive yet')).toBeVisible();
  await expect(connection.getByRole('listitem').filter({ hasText: `inlet-${connectionId}` })).toHaveCount(3);
  expect(ses.queues.has(`inlet-${connectionId}`)).toBe(false);
  await connection.getByText('Create them yourself, with a template').click();
  await expect(connection.getByText('AWS::SQS::Queue"').first()).toBeVisible();
  await connection.getByRole('button', { name: 'Create them at Amazon SES' }).click();
  await expect(connection.getByText('Everything is in place.')).toBeVisible();
  expect(ses.queues.has(`inlet-${connectionId}`)).toBe(true);
  await expect(connection.getByLabel('Configuration set (optional)')).toHaveValue(`inlet-${connectionId}`);

  // Step 3, offered where step 2 was made. The records, each part with its button and both names, and what is found while one waits.
  await expect(page.getByRole('note').filter({ hasText: 'Next: prove that a domain is yours.' })).toBeVisible();
  await page.getByRole('button', { name: 'Connections', exact: true }).click();
  await expect(step(page)).toContainText('Prove that a domain is yours');
  await step(page).getByRole('link', { name: 'Add a domain' }).click();
  await page.getByLabel('Domain', { exact: true }).fill('https://news.example.com');
  await page.getByRole('button', { name: 'Add the domain' }).click();
  await expect(page.getByRole('alert')).toContainText('That is not a domain');
  await page.getByLabel('Domain', { exact: true }).fill('news.example.com');
  await page.getByRole('button', { name: 'Add the domain' }).click();
  const domain = page.getByTestId('domain-page');
  await expect(domain.getByRole('heading', { name: 'news.example.com', level: 2 })).toBeVisible();
  await expect(domain.getByText('Waiting for its DNS records')).toBeVisible();
  const records = domain.getByTestId('dns-record');
  await expect(records).toHaveCount(4);
  await records.first().getByRole('button', { name: /whole name/ }).click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('t1._domainkey.news.example.com');
  await records.first().getByRole('button', { name: /short name/ }).click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('t1._domainkey.news');
  await records.first().getByRole('button', { name: /the value/ }).click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('t1.abc.dkim.amazonses.com');
  // The DMARC record is created in the same place, so it stands with the others.
  await expect(records.last()).toContainText('v=DMARC1; p=none');
  await expect(records.last()).toContainText('_dmarc.news');
  await expect(domain.getByText('Open the DNS records of example.com there')).toBeVisible();
  await expect(records.first()).toContainText('proves that a message was signed for this domain');
  // Each button is told from the others by whoever does not see them.
  const buttons = await records.getByRole('button').evaluateAll((all) => all.map((one) => one.getAttribute('aria-label')));
  expect(new Set(buttons).size).toBe(12);
  publish('news.example.com');
  // Nobody presses anything on this page: the check is made elsewhere, as the worker's is.
  await page.waitForTimeout(5_200);
  await s.api(`/domains/${new URL(page.url()).searchParams.get('open')}/check`, {});
  await expect(domain.getByRole('heading', { name: 'You can send from it' })).toBeVisible({ timeout: 15_000 });
  await expect(domain.getByRole('status').filter({ hasText: 'news.example.com: Verified.' })).toBeAttached();
  await expect(domain.getByTestId('finding-dmarc')).toContainText('Right');

  // Step 4.
  await domain.getByRole('link', { name: 'Create a sender on it' }).click();
  await page.getByLabel('From name').fill('Harbour, "Notes"');
  await page.getByLabel('From address').fill('hello@elsewhere.example');
  await page.getByRole('button', { name: 'Create the sender' }).click();
  await expect(page.getByRole('alert')).toContainText('elsewhere.example is not a sending domain');
  await page.getByLabel('From address').fill('hello@news.example.com');
  await page.getByLabel('Postal address').fill('1 quai du Port\n13002 Marseille');
  await page.getByRole('button', { name: 'Create the sender' }).click();
  await expect(page.getByTestId('sender-row').filter({ hasText: 'hello@news.example.com' })).toBeVisible();

  // Step 5: the choice itself, with the connection of these steps and a sender that may leave through it.
  await step(page).getByRole('link', { name: 'Choose for transactional messages' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByLabel('Connection').locator('option:checked')).toHaveText('Amazon SES');
  await expect(dialog.getByLabel('Default sender').locator('option:checked')).toHaveText('Harbour, "Notes" <hello@news.example.com>');
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByTestId('stream-row').filter({ hasText: 'Transactional' })).toContainText('Amazon SES');
  await expect(page.getByRole('button', { name: 'Change what transactional messages use' })).toBeFocused();
  await expect(page.getByTestId('setup-steps')).toHaveCount(0);

  // Step 6. In the sandbox SES refuses an address nobody verified: it did not leave, and the page does not say that it did.
  await page.getByRole('note').getByRole('link', { name: 'Send yourself a message' }).click();
  ses.onSend = () => refuses(400, 'MessageRejected', `Email address is not verified. The following identities failed the check in region EU-WEST-1: ${E2E.adminEmail}`);
  await connection.getByRole('button', { name: 'Send it' }).click();
  const followed = connection.getByTestId('diagnostic');
  await expect(followed).toContainText('Does it leave? No. The AWS account is in the sandbox', { timeout: 15_000 });
  await expect(followed).toContainText('Verify this one under Identities in the SES console');
  await expect(followed).toContainText('There is nothing to report on.');
  ses.onSend = () => undefined;

  // It leaves, and news of it comes back.
  await connection.getByRole('button', { name: 'Send it' }).click();
  await expect(followed).toContainText('Yes. The provider took it', { timeout: 15_000 });
  await expect(followed).toContainText('Yes. Delivered', { timeout: 20_000 });
  expect(ses.sent.at(-1)!.Destination.ToAddresses[0]).toContain(E2E.adminEmail);
  // The page follows, without being asked again, and the steps are over.
  await expect(connection.getByText('They arrive. The last one came')).toBeVisible();
  await page.getByRole('button', { name: 'Connections', exact: true }).click();
  await expect(page.getByTestId('connection-row').first()).toBeVisible();
  await expect(page.getByText('Send yourself a message')).toHaveCount(0);

  // Marketing on the same domain: allowed, and advised against.
  await s.api('/streams/marketing', { connectionId, defaultSenderId: (await s.api('/senders')).senders.find((one: { sample: boolean }) => !one.sample).id }, 'PUT');
  await page.goto(s.at('delivery&panel=connections'));
  await expect(page.getByText('Give marketing a connection of its own, or at least another domain, such as letters.example.com.')).toBeVisible();
});

test('a credential that fails says so, is replaced without being shown, and a connection goes with what remains named', async ({ page, request }) => {
  const s = await seed(request, 'Credential');
  ses.onAny = (action) => (action.startsWith('ses:') ? { status: 403, name: 'UnrecognizedClientException', message: 'The security token included in the request is invalid.' } : undefined);
  const { id } = await connect(s);
  await signIn(page);
  await page.goto(s.at(`delivery&panel=connections&open=${id}`));
  const connection = page.getByTestId('connection-page');
  await expect(connection.getByText('Does not work')).toBeVisible();
  await expect(connection.getByText('Nothing can leave through it.')).toBeVisible();
  ses.onAny = () => undefined;

  await connection.getByRole('button', { name: 'Replace the credential' }).click();
  await expect(connection.getByRole('heading', { name: 'Settings and credential' })).toBeFocused();
  await expect(connection.getByText('Credential ending in')).toContainText('0001');
  await connection.getByRole('button', { name: 'Replace', exact: true }).click();
  await connection.getByLabel(/^Access key ID/).fill('AKIAE2ETEST000000002');
  await expect(connection.getByRole('button', { name: 'Save', exact: true })).toBeDisabled();
  await connection.getByLabel(/^Secret access key/).fill(CREDENTIAL.secret);
  // Leaving now would lose it, and asks.
  await page.getByRole('tab', { name: 'Settings' }).click();
  await expect(page.getByRole('dialog')).toContainText('is not saved');
  await page.getByRole('dialog').getByRole('button', { name: 'Keep editing' }).click();
  await connection.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(connection.getByText('Credential ending in')).toContainText('0002');
  await expect(connection.getByText('Does not work')).toHaveCount(0);
  expect(await page.content()).not.toContain(CREDENTIAL.secret);

  // Setting events up without the permission: the provider's words, and the way without it.
  ses.denied.add('SNS:CreateTopic');
  await connection.getByRole('button', { name: 'Create them at Amazon SES' }).click();
  await expect(connection.getByRole('alert')).toContainText('The provider refused');
  await expect(connection.getByText('use the template below')).toBeVisible();
  ses.denied.clear();
  await connection.getByRole('button', { name: 'Create them at Amazon SES' }).click();
  await expect(connection.getByText('Everything is in place.')).toBeVisible();

  // Paused by a person: what waits, and who ends it.
  await connection.getByRole('button', { name: 'Pause' }).click();
  await expect(page.getByRole('dialog')).toContainText('No stream uses it');
  await page.getByRole('dialog').getByRole('button', { name: 'Pause it' }).click();
  await expect(connection.getByText('It stays so until an Admin resumes it.')).toBeVisible();
  await expect(connection.getByText('New requests are refused meanwhile')).toBeVisible();
  await expect(connection.getByRole('button', { name: 'Send it' })).toHaveCount(0);
  await connection.getByRole('button', { name: 'Resume' }).click();
  await expect(connection.getByRole('button', { name: 'Pause' })).toBeVisible();
  await expect(connection.getByText('Nothing leaves through it.')).toHaveCount(0);

  await connection.getByRole('button', { name: 'Delete' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByText(`SQS queue inlet-${id}`)).toBeVisible();
  await dialog.getByRole('button', { name: 'Delete' }).click();
  await expect(page.getByRole('heading', { name: 'Amazon SES is deleted' })).toBeVisible();
  await expect(page.getByText(`SNS topic inlet-${id}`)).toBeVisible();
  await page.getByRole('button', { name: 'Connections', exact: true }).click();
  await expect(page.getByTestId('connection-row')).toHaveCount(1);
});

test('Resend: the same screens from another form, a webhook made by hand, and a domain the account has', async ({ page, request }) => {
  const s = await seed(request, 'Resend');
  resend.domains = [domainOf('mail.harbour.example'), domainOf('new.harbour.example', { status: 'pending', records: recordsOf('new.harbour.example', 'pending') })];
  await signIn(page);
  await page.goto(s.at('delivery&panel=connections&open=new-connection'));
  await page.getByRole('radio', { name: 'Resend' }).click();
  await expect(page.getByText('United States').first()).toBeVisible();
  await page.getByLabel('API key').fill(FULL_KEY);
  await page.getByLabel(/Messages a day in your plan/).fill('100');
  await page.getByRole('button', { name: 'Connect Resend' }).click();
  const connection = page.getByTestId('connection-page');
  // This server has no public HTTPS address, so Resend could not post to it: said, with the way by hand.
  await connection.getByRole('button', { name: 'Create it at Resend' }).click();
  await expect(connection.getByRole('alert')).toContainText('public HTTPS address');
  const id = new URL(page.url()).searchParams.get('open')!;
  await expect(connection.getByText(`/v1/email-provider-events/${id}`).last()).toBeVisible();
  const secret = `whsec_${Buffer.from('a secret of the e2e suite').toString('base64')}`;
  await connection.getByRole('button', { name: 'Replace', exact: true }).click();
  await connection.getByLabel(/Signing secret of the webhook/).fill(secret);
  await connection.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(connection.getByText(/signing secret ending in/)).toBeVisible();

  await connection.getByRole('link', { name: 'Add a domain' }).click();
  await page.getByRole('button', { name: 'Bring in mail.harbour.example' }).click();
  const domain = page.getByTestId('domain-page');
  await expect(domain.getByText('Verified').first()).toBeVisible();
  await domain.getByRole('link', { name: 'Create a sender on it' }).click();
  await page.getByLabel('From name').fill('Harbour');
  await page.getByLabel('From address').fill('hello@mail.harbour.example');
  await page.getByRole('button', { name: 'Create the sender' }).click();

  await page.goto(s.at(`delivery&panel=connections&open=${id}`));
  await connection.getByRole('button', { name: 'Send it' }).click();
  await expect(connection.getByTestId('diagnostic')).toContainText('Yes. The provider took it', { timeout: 15_000 });
  const reference = resend.sent.at(-1)!.reference!;
  const payload = JSON.stringify({ ...resendEvent('email.delivered', reference, { email_id: resend.sent.at(-1)!.id }), created_at: new Date().toISOString() });
  expect((await request.post(`/v1/email-provider-events/${id}`, { data: Buffer.from(payload), headers: { 'content-type': 'application/json', ...signPost(secret, `evt_${randomUUID()}`, payload) } })).status()).toBeLessThan(300);
  await expect(connection.getByTestId('diagnostic')).toContainText('Yes. Delivered', { timeout: 15_000 });
});

test('a warm-up is seen before it starts, then paused, advanced and ended; a paused domain is resumed; the guard has bounds', async ({ page, request }) => {
  test.setTimeout(90_000);
  const s = await seed(request, 'Limits');
  const { domainId } = await sending(s, 'warm.example.com');
  await signIn(page);
  await page.goto(s.at('delivery&panel=limits'));
  // What belongs to Release 11 is not there.
  await expect(page.getByText(/quiet hours|frequency/i)).toHaveCount(0);
  await page.getByRole('link', { name: 'Plan a warm-up' }).click();
  await page.getByLabel('Messages on the first day').fill('5');
  await expect(page.getByText('A whole number, 10 or more.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Start today' })).toBeDisabled();
  await page.getByLabel('Messages on the first day').fill('50');
  await page.getByText('Every day in figures').click();
  await expect(page.getByTestId('warmup-volumes').locator('li')).toHaveText(['Day 150', 'Day 270', 'Day 3100', 'Day 4140', 'Day 5200', 'Day 6300', 'Day 7400', 'Day 8600', 'Day 9850', 'Day 101,200', 'Day 111,700', 'Day 122,500', 'Day 133,500', 'Day 145,000']);
  await page.getByRole('button', { name: 'Start today' }).click();
  const plan = page.getByTestId('warmup');
  await expect(plan).toContainText('Day 1 of 14.');
  await expect(plan).toContainText('50 more may be sent today');
  // It cannot be taken back, so it asks.
  await plan.getByRole('button', { name: 'Begin day 2' }).click();
  await expect(page.getByRole('dialog')).toContainText('70 messages may then leave in a day');
  await expect(page.getByRole('dialog')).toContainText('A plan does not go back a day.');
  await page.getByRole('dialog').getByRole('button', { name: 'Begin day 2' }).click();
  await expect(plan).toContainText('70 more may be sent today');
  await plan.getByRole('button', { name: 'Pause' }).click();
  await expect(plan).toContainText('The same day comes again until you go on.');
  await plan.getByRole('button', { name: 'Go on' }).click();
  await plan.getByRole('button', { name: 'Only warn' }).click();
  await expect(page.getByRole('dialog')).toContainText('Nothing waits now.');
  await page.getByRole('dialog').getByRole('button', { name: 'Only warn' }).click();
  await expect(plan.getByText('Only warns', { exact: true })).toBeVisible();
  await plan.getByRole('button', { name: 'End it' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'End the plan' }).click();
  await expect(page.getByText('No domain is warming up')).toBeVisible();
  await expect(page.getByText('1 plan that ended')).toBeVisible();

  await page.getByLabel('Refused for good, in % of accepted').fill('9');
  await page.getByTestId('guard').getByRole('button', { name: 'Save' }).click();
  await expect(page.getByRole('alert')).toBeVisible();
  await page.getByLabel('Refused for good, in % of accepted').fill('1.5');
  await page.getByTestId('guard').getByRole('button', { name: 'Save' }).click();
  await expect(page.getByText('Limits saved.')).toBeVisible();
  expect((await s.api('/limits')).guard.bouncePercent).toBe(1.5);

  const sql = new Client({ connectionString: `postgresql://inlet:inlet@127.0.0.1:5433/${E2E.database}` });
  await sql.connect();
  await sql.query(`update email_domains set bulk_paused_at = now(), bulk_pause_reason = 'Outlook refused it: 550 5.7.515 Access denied.' where id = $1`, [domainId]);
  await sql.end();
  await page.goto(s.at(`delivery&panel=domains&open=${domainId}`));
  await expect(page.getByText('Transactional messages go on.')).toBeVisible();
  await expect(page.getByText('550 5.7.515')).toBeVisible();
  await page.getByRole('button', { name: 'Resume' }).click();
  await expect(page.getByText('Transactional messages go on.')).toHaveCount(0);

  // The return path that is proposed, whose records join the others.
  await page.getByRole('button', { name: 'Use bounce.warm.example.com' }).click();
  await expect(page.getByTestId('dns-record').filter({ hasText: 'bounce.warm.example.com' }).first()).toBeVisible();

  // A domain that a sender uses is not deleted, and the refusal is where the act was.
  await page.getByRole('button', { name: 'Delete' }).click();
  await expect(page.getByRole('dialog')).toContainText('It remains at the provider');
  await page.getByRole('dialog').getByRole('button', { name: 'Delete' }).click();
  await expect(page.getByRole('dialog').getByRole('alert')).toContainText('The sender Harbour Notes has its address on warm.example.com');
});

test('the link domain: what to create and forward, what is wrong, and used once it answers as this deployment', async ({ page, request }) => {
  const s = await seed(request, 'Links');
  await signIn(page);
  await page.goto(s.at('delivery&panel=domains'));
  const card = page.getByTestId('link-domain');
  await expect(card).toContainText('the address of this Inlet');
  await card.getByLabel('Use').selectOption(E2E.linkDomain);
  await expect(card).toContainText('Links already sent keep the address they were sent with');
  await card.getByRole('button', { name: 'Save' }).click();
  await expect(card).toContainText(`${E2E.linkDomain} is not used yet`);
  await expect(card).toContainText('could not be reached over HTTPS');
  await expect(card).toContainText('/e/, /m/, and /n/');
  await expect(card.getByRole('button', { name: 'Copy the name of the link domain record' })).toBeVisible();

  // The operator's proxy, which passes the Host header on.
  const proxy = http.createServer((incoming, answer) => {
    http.request(`${E2E.baseUrl}${incoming.url}`, { method: incoming.method, headers: { ...incoming.headers, host: E2E.linkDomain } }, (from) => (answer.writeHead(from.statusCode!, from.headers), from.pipe(answer))).end();
  });
  await new Promise<void>((resolve) => proxy.listen(E2E.linkDomainPort, '127.0.0.1', resolve));
  try {
    await card.getByRole('button', { name: 'Check now' }).click();
    await expect(card).toContainText(`The links of new messages lead to ${E2E.linkDomain}.`);
  } finally {
    proxy.closeAllConnections();
    await new Promise((resolve) => proxy.close(resolve));
  }
});

test('a webhook: its address is checked, its secret shown once, a test and a real event received, sent again, paused, rotated, deleted', async ({ page, request }) => {
  const s = await seed(request, 'Webhooks');
  program.reset();
  await signIn(page);
  await page.goto(s.at('settings&panel=webhooks'));
  await expect(page.getByText('No webhook')).toBeVisible();
  await page.getByRole('link', { name: 'New webhook' }).click();
  await expect(page.getByText('Requests carry the address and the user ID')).toBeVisible();
  await page.getByLabel('Name').fill('CRM');
  await page.getByLabel('Address', { exact: true }).fill('https://elsewhere.example/crm');
  await expect(page.getByText('This server does not allow https://elsewhere.example')).toBeVisible();
  await page.getByLabel('Address', { exact: true }).fill(`${E2E.webhookOrigin}/crm`);
  await expect(page.getByRole('button', { name: 'Create the webhook' })).toBeDisabled();
  await page.getByRole('checkbox', { name: /A contact is added/ }).click();
  await page.getByRole('button', { name: 'Create the webhook' }).click();
  await expect(page.getByText('Copy the secret now. It is not shown again.')).toBeVisible();
  const secret = await page.getByRole('note').filter({ hasText: 'Copy the secret now' }).locator('code').innerText();
  expect(secret).toMatch(/^whsec_/);

  // Leaving without having stored it asks.
  await page.getByRole('tab', { name: 'General' }).click();
  await expect(page.getByRole('dialog')).toContainText('Have you stored the secret?');
  await page.getByRole('dialog').getByRole('button', { name: 'Go back to it' }).click();
  await page.getByRole('button', { name: 'I have stored it' }).click();
  await expect(page.getByText(secret)).toHaveCount(0);

  const log = page.getByTestId('deliveries');
  await log.getByRole('button', { name: 'Send a test' }).click();
  await expect(log).toContainText(/Your program took the test: HTTP 200/, { timeout: 15_000 });
  expect(verify(secret, program.received[0]!.headers, program.received[0]!.raw)).toBe(true);

  // A program that answers an error, in its own words, which are text and nothing more.
  program.answer = (response) => void response.writeHead(500).end('<img src=x onerror=alert(1)> database is down');
  await s.api('/contacts', { address: 'ada@example.com', userId: 'user_1' });
  await expect(page.getByTestId('delivery-row').filter({ hasText: 'contact.created' })).toContainText('HTTP 500', { timeout: 15_000 });
  await log.getByRole('button', { name: /^contact.created/ }).click();
  await expect(log.getByText('<img src=x onerror=alert(1)> database is down')).toBeVisible();
  await expect(log.getByText('"ada@example.com"')).toBeVisible();
  program.answer = (response) => void response.end('ok');
  await log.getByRole('button', { name: 'Send again: contact.created' }).click();
  await expect(page.getByTestId('delivery-row').filter({ hasText: 'contact.created' })).toContainText('Taken', { timeout: 15_000 });

  await page.getByRole('button', { name: 'Pause' }).click();
  await expect(page.getByText('Its events wait, for 30 days at most, and leave when you resume.')).toBeVisible();
  await page.getByRole('button', { name: 'Resume' }).click();
  await expect(page.getByRole('button', { name: 'Pause' })).toBeVisible();
  await page.getByRole('button', { name: 'Rotate the secret' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Rotate' }).click();
  await expect(page.getByText('Copy the secret now. It is not shown again.')).toBeVisible();
  await page.getByRole('button', { name: 'I have stored it' }).click();
  // Only what is changed goes, and it is kept.
  await page.getByLabel('Only messages with one of these labels').fill('receipt, invoice');
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByText('Webhook saved.')).toBeVisible();
  expect((await s.api('/webhooks')).webhooks[0].filters.labels).toEqual(['receipt', 'invoice']);
  await page.getByRole('button', { name: 'Delete' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Delete' }).click();
  await expect(page.getByText('No webhook')).toBeVisible();

  // All of it is in the activity, with who did it and no address.
  await page.getByRole('tab', { name: 'Activity' }).click();
  const activity = page.getByTestId('activity-row');
  await expect(activity.first()).toContainText('The webhook CRM was deleted.');
  await expect(activity.first()).toContainText('Operator');
  await expect(activity.filter({ hasText: 'The secret of the webhook CRM was rotated.' })).toHaveCount(1);
  await expect(page.getByText('ada@example.com')).toHaveCount(0);
});

test('tracking, retention, notifications and keys: chosen, asked about when something is lost, and kept', async ({ page, request }) => {
  const s = await seed(request, 'Settings');
  await signIn(page);
  await page.goto(s.at('settings&panel=tracking'));
  await expect(page.getByRole('radio', { name: 'Count clicks in total' })).toBeChecked();
  await expect(page.getByRole('radio', { name: 'Do not count openings' })).toBeChecked();
  await page.getByRole('radio', { name: 'Do not count clicks' }).click();
  await page.getByRole('radio', { name: /Also know who opened/ }).click();
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByText('It applies to messages that leave from now on.')).toBeVisible();
  expect((await s.api('')).tracking).toEqual({ clicks: 'off', opens: 'individual' });

  await page.getByRole('tab', { name: 'General' }).click();
  await page.getByLabel('Messages, in months').fill('6');
  await page.getByRole('button', { name: 'Save' }).last().click();
  await expect(page.getByRole('dialog')).toContainText('messages, with their events, older than 6 months');
  await page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click();
  expect((await s.api('')).retention.messageMonths).toBe(13);
  await page.getByRole('button', { name: 'Save' }).last().click();
  await page.getByRole('dialog').getByRole('button', { name: 'Shorten and delete' }).click();
  await expect(page.getByText('Retention saved.')).toBeVisible();

  await page.getByRole('tab', { name: 'Notifications' }).click();
  const domains = page.getByRole('switch', { name: 'A domain has a problem' });
  await expect(domains).toBeChecked();
  await domains.click();
  await expect(domains).not.toBeChecked();
  expect((await s.api('/slack-notifications')).emailKinds).toMatchObject({ email_domain_problem: false, email_connection_problem: true });

  await page.getByRole('tab', { name: 'Keys and agents' }).click();
  await expect(page.getByText('Add or resume a connection, replace its credential')).toBeVisible();
  await page.getByRole('tab', { name: 'Activity' }).click();
  await expect(page.getByText('Retention changed: messages from 13 to 6.')).toBeVisible();
  await expect(page.getByText(/^Tracking changed: .*clicks from total to off/)).toBeVisible();
});

test('without a key or an allowed origin, what is missing is explained before anything is typed', async ({ page, request }) => {
  const s = await seed(request, 'Operator');
  // The server of the suite has both: only the two facts are changed in its answers.
  await page.route('**/providers', async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...(await response.json()), canStoreCredentials: false } });
  });
  await page.route('**/webhooks', async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...(await response.json()), allowedOrigins: [], canStoreSecrets: false } });
  });
  await signIn(page);
  await page.goto(s.at('delivery&panel=connections&open=new-connection'));
  await expect(page.getByText('If you run this server:')).toBeVisible();
  await expect(page.getByText('If somebody else runs it:')).toBeVisible();
  await expect(page.getByText('openssl rand -base64 32')).toBeVisible();
  await page.goto(s.at('settings&panel=webhooks'));
  await expect(page.getByText('This server allows no address to send to yet.')).toBeVisible();
  await expect(page.getByRole('link', { name: 'New webhook' })).toHaveCount(0);
});

test('a Creator and a Viewer are offered what they may do, and told who does the rest', async ({ page, request, browser }) => {
  test.setTimeout(90_000);
  const s = await seed(request, 'Roles');
  const { connectionId, domainId, senderId } = await sending(s, 'roles.example.com');
  await s.api(`/connections/${connectionId}/pause`, {});

  const creator = await as(browser, request, s, 'creator');
  await creator.goto(s.at('delivery&panel=connections'));
  await expect(creator.getByText('Only an Admin adds or changes one.')).toBeVisible();
  await expect(creator.getByRole('link', { name: 'Connect a provider' })).toHaveCount(0);
  await expect(creator.getByRole('button', { name: /^Change what/ })).toHaveCount(0);
  await creator.getByRole('link', { name: 'Amazon SES' }).click();
  await expect(creator.getByText('Only an Admin resumes it')).toBeVisible();
  await expect(creator.getByRole('button', { name: 'Check now' })).toBeVisible();
  await expect(creator.getByRole('heading', { name: 'Settings and credential' })).toHaveCount(0);
  await expect(creator.getByRole('heading', { name: 'Delete this connection' })).toHaveCount(0);
  await creator.goto(s.at(`delivery&panel=domains&open=${senderId}`));
  await creator.getByLabel('From name').fill('By a Creator');
  await creator.getByRole('button', { name: 'Save' }).click();
  await expect(creator.getByText('Sender saved.')).toBeVisible();
  await creator.goto(s.at('settings&panel=webhooks'));
  await expect(creator.getByText('Webhooks are for Admins')).toBeVisible();
  await creator.goto(s.at('settings&panel=tracking'));
  await expect(creator.getByRole('radio', { name: 'Count clicks in total' })).toBeDisabled();
  await expect(creator.getByText('Only an Admin can change these settings.')).toBeVisible();

  const viewer = await as(browser, request, s, 'viewer');
  const refused: string[] = [];
  viewer.on('response', (response) => response.status() === 403 && refused.push(response.url()));
  await viewer.goto(s.at('delivery'));
  await expect(viewer.getByText('Not enough mail to judge').first()).toBeVisible();
  await expect(viewer.getByTestId('setup-steps')).toHaveCount(0);
  await viewer.getByRole('tab', { name: 'Connections' }).click();
  await expect(viewer.getByText('A Creator or an Admin of this email database can see them.', { exact: false })).toBeVisible();
  await viewer.getByRole('tab', { name: 'Domains and senders' }).click();
  await expect(viewer.getByRole('link', { name: 'Add a domain' })).toHaveCount(0);
  await expect(viewer.getByRole('link', { name: 'New sender' })).toHaveCount(0);
  await expect(viewer.getByText('Only an Admin changes it.')).toBeVisible();
  await viewer.getByRole('link', { name: 'roles.example.com', exact: true }).click();
  await viewer.getByText('The 3 records your provider asked for, all found').click();
  await expect(viewer.getByTestId('dns-record').first()).toBeVisible();
  await expect(viewer.getByRole('button', { name: 'Check now' })).toHaveCount(0);
  await expect(viewer.getByRole('button', { name: 'Delete' })).toHaveCount(0);
  await viewer.goto(s.at('delivery&panel=domains&open=inspect-domain'));
  dns.set('other.example', { SOA: true, TXT: ['v=spf1 -all'] });
  await viewer.getByLabel('Domain', { exact: true }).fill('other.example');
  await viewer.getByRole('button', { name: 'Inspect' }).click();
  await expect(viewer.getByTestId('finding-dmarc')).toContainText('Missing');
  await viewer.goto(s.at('delivery&panel=limits'));
  await expect(viewer.getByRole('link', { name: 'Plan a warm-up' })).toHaveCount(0);
  await expect(viewer.getByLabel('Refused for good, in % of accepted')).toBeDisabled();
  await viewer.goto(s.at('settings&panel=activity'));
  await expect(viewer.getByText('The domain roles.example.com was added.')).toBeVisible();
  // Nothing was asked that the server had to refuse.
  expect(refused).toEqual([]);
  expect(domainId).toMatch(/^edm_/);
  for (const one of [creator, viewer]) await one.context().close();
});

/** In place of an answer that never came. */
const cut = (page: Page, path: string, method = 'POST') => page.route(path, (route) => (route.request().method() === method ? route.abort() : route.fallback()));

test('a paused connection says how many wait and that the rest is refused; the test connection reaches nobody; both are said before', async ({ page, request, browser }) => {
  const s = await seed(request, 'Paused');
  const { connectionId } = await sending(s, 'paused.example.com');
  const [sender] = (await s.api('/senders')).senders.filter((one: { sample: boolean }) => !one.sample);
  await s.api('/streams/transactional', { connectionId, defaultSenderId: sender.id }, 'PUT');
  const receipt = { to: 'ada@example.com', content: { en: { format: 'text', subject: 'Receipt', preheader: '', text: 'Paid.' } } };
  // Accepted while SES gives no answer in time, so that they are still there when it is paused.
  ses.onSend = () => refuses(429, 'TooManyRequestsException', 'Maximum sending rate exceeded.');
  for (let n = 0; n < 3; n += 1) await s.api('/messages', receipt);

  // A Creator may stop it and could not start it again: it is said before, and nothing is done by a double click.
  const creator = await as(browser, request, s, 'creator');
  await creator.goto(s.at(`delivery&panel=connections&open=${connectionId}`));
  await creator.getByRole('button', { name: 'Pause' }).click();
  await expect(creator.getByRole('dialog')).toContainText('The transactional messages leave through it.');
  await expect(creator.getByRole('dialog')).toContainText('New requests are refused until then, with connection_not_ready');
  await expect(creator.getByRole('dialog')).toContainText('Only an Admin can resume it.');
  await creator.getByRole('dialog').getByRole('button', { name: 'Pause it' }).click();
  await expect(creator.getByText('Only an Admin resumes it', { exact: true })).toBeVisible();
  await creator.context().close();
  const sql = new Client({ connectionString: `postgresql://inlet:inlet@127.0.0.1:5433/${E2E.database}` });
  await sql.connect();
  await sql.query(`update email_messages set not_before = now() where email_database_id = $1 and state = 'queued'`, [s.databaseId]);
  await sql.end();

  await signIn(page);
  await page.goto(s.at(`delivery&panel=connections&open=${connectionId}`));
  await expect(page.getByText('3 messages accepted before wait, and leave in their order when it sends again.')).toBeVisible();
  await expect(page.getByText('New requests are refused meanwhile')).toBeVisible();
  expect((await request.post(`/v1/email-databases/${s.databaseId}/messages`, { data: receipt })).status()).toBe(409);
  ses.onSend = () => undefined;
  await page.getByRole('button', { name: 'Resume' }).click();
  await expect(page.getByText('Nothing leaves through it.')).toHaveCount(0);
  await expect.poll(async () => (await s.api(`/connections/${connectionId}`)).waiting, { timeout: 15_000 }).toBe(0);

  await page.goto(s.at('delivery&panel=connections'));
  await page.getByRole('button', { name: 'Change what transactional messages use' }).click();
  await page.getByRole('dialog').getByLabel('Connection').selectOption({ label: 'Test connection, delivers nothing' });
  await expect(page.getByRole('dialog')).toContainText('From now on these messages are accepted and reach nobody');
  // The way back closes the question, as Escape does.
  await page.goBack();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  expect((await s.api('/streams')).streams.find((one: { stream: string }) => one.stream === 'transactional').connectionId).toBe(connectionId);
});

test('two connections of one name: only what is of the one deleted is named, and news that is awaited is given up knowingly', async ({ page, request }) => {
  test.setTimeout(90_000);
  const s = await seed(request, 'Same name');
  const kept = await sending(s, 'kept.example.com');
  const gone = await sending(s, 'gone.example.com');
  const queues = [...ses.queues];
  // Its event never comes.
  ses.queues.get(`inlet-${gone.connectionId}`)!.messages.push = () => 0;
  const { messageId } = await s.api(`/connections/${gone.connectionId}/diagnostic`, {});
  await expect.poll(async () => (await s.api(`/messages/${messageId}`)).state, { timeout: 15_000 }).toBe('accepted');
  await signIn(page);
  await page.goto(s.at(`delivery&panel=connections&open=${gone.connectionId}`));
  await page.getByRole('button', { name: 'Delete' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByText('domain gone.example.com')).toBeVisible();
  await expect(dialog.getByText(`SQS queue inlet-${gone.connectionId}`)).toBeVisible();
  await expect(dialog.getByText('kept.example.com')).toHaveCount(0);
  await expect(dialog.getByText(`inlet-${kept.connectionId}`)).toHaveCount(0);
  await dialog.getByRole('button', { name: 'Delete' }).click();
  await expect(dialog.getByRole('alert')).toContainText('It was not deleted: 1 message sent through it in the last seven days waits for news.');
  await expect(dialog.getByRole('button', { name: 'Delete' })).toBeDisabled();
  await dialog.getByRole('checkbox', { name: /I accept to lose that news/ }).click();
  await dialog.getByRole('button', { name: 'Delete' }).click();
  await expect(page.getByRole('heading', { name: 'Amazon SES is deleted' })).toBeFocused();
  expect((await s.api('/connections')).connections.map((one: { id: string }) => one.id)).toContain(kept.connectionId);
  expect(ses.queues.size).toBe(queues.length);
  // Another of the same provider is proposed under a name of its own.
  await page.goto(s.at('delivery&panel=connections&open=new-connection'));
  await page.getByRole('radio', { name: 'Amazon SES' }).click();
  await expect(page.getByLabel('Name')).toHaveValue('Amazon SES 2');
});

test('a published template keeps its sender, so a stream moves in the order the page gives', async ({ page, request }) => {
  const s = await seed(request, 'Template');
  await s.api('/templates', { name: 'Receipt', purpose: 'transactional', content: { en: { subject: 's', preheader: 'p', markdown: 'x' } } });
  await s.api('/templates/receipt/publish', { revision: 0 });
  await sending(s, 'template.example.com');
  await signIn(page);
  await page.goto(s.at('delivery&panel=connections'));
  await page.getByTestId('setup-steps').getByRole('link', { name: 'Choose for transactional messages' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(dialog.getByRole('alert')).toContainText('published template Receipt');
  await dialog.getByRole('button', { name: 'Change the sender only' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByTestId('stream-row').filter({ hasText: 'Transactional' })).toContainText('Test connection');
  await expect(page.getByTestId('stream-row').filter({ hasText: 'Transactional' })).toContainText('hello@template.example.com');
  const { revision } = await s.api('/templates/receipt');
  await s.api('/templates/receipt/publish', { revision });
  await page.getByTestId('setup-steps').getByRole('link', { name: 'Choose for transactional messages' }).click();
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByTestId('stream-row').filter({ hasText: 'Transactional' })).toContainText('Amazon SES');
});

test('a double click is one act, a lost answer is not repeated blindly, and a secret is in no address and survives no reload', async ({ page, request }) => {
  const s = await seed(request, 'Presses');
  await signIn(page);
  await page.goto(s.at('settings&panel=webhooks&open=new-webhook'));
  await page.getByLabel('Name').fill('CRM');
  await page.getByLabel('Address', { exact: true }).fill(`${E2E.webhookOrigin}/crm`);
  await page.getByRole('radio', { name: 'Everything' }).click();
  await cut(page, '**/webhooks');
  await page.getByRole('button', { name: 'Create the webhook' }).click();
  await expect(page.getByRole('alert')).toContainText('may have been made all the same. Look under Webhooks before you try again');
  await expect(page.getByLabel('Name')).toHaveValue('CRM');
  await page.unroute('**/webhooks');
  await page.getByRole('button', { name: 'Create the webhook' }).dblclick();
  const secret = await page.getByRole('note').filter({ hasText: 'Copy the secret now' }).locator('code').innerText();
  expect((await s.api('/webhooks')).webhooks).toHaveLength(1);
  const [webhook] = (await s.api('/webhooks')).webhooks;
  // The address is that of the webhook, so a reload shows it, and not a form that would make another.
  await expect(page).toHaveURL(new RegExp(`open=${webhook.id}`));
  expect(await page.evaluate(() => JSON.stringify([location.href, history.state, { ...localStorage }, { ...sessionStorage }]))).not.toContain(secret);
  page.once('dialog', (ask) => void ask.accept());
  await page.reload();
  await expect(page.getByRole('heading', { name: 'CRM', level: 2 })).toBeVisible();
  expect(await page.content()).not.toContain(secret);
  await expect(page.getByText(/Its secret ends in/)).toContainText(secret.slice(-4));
  await expect(page.getByText(/Its secret ends in/)).toContainText('rotate it to have a new one');

  // The answer is quicker than the second click, which would press Resume where Pause was.
  await page.getByRole('button', { name: 'Pause' }).dblclick();
  await expect(page.getByRole('button', { name: 'Resume' })).toBeVisible();
  await page.waitForTimeout(500);
  expect((await s.api('/webhooks')).webhooks[0].state).toBe('paused');
});

test('two people at once: a save sends only what one changed, and what the other changed shows', async ({ page, request }) => {
  const s = await seed(request, 'Two');
  const connection = await connect(s);
  await signIn(page);
  await page.goto(s.at('settings&panel=general'));
  await page.getByLabel('Their content, in days').fill('10');
  await s.api('', { retention: { eventDays: 60 }, name: 'Renamed by a colleague' }, 'PATCH');
  await page.getByRole('button', { name: 'Save' }).last().click();
  await expect(page.getByRole('dialog')).toContainText('the text and values of messages older than 10 days');
  await page.getByRole('dialog').getByRole('button', { name: 'Shorten and delete' }).click();
  await expect(page.getByText('Retention saved.')).toBeVisible();
  expect((await s.api('')).retention).toEqual({ messageMonths: 13, contentDays: 10, eventDays: 60, customEventMonths: 13 });
  await expect(page.getByLabel('Events, in days')).toHaveValue('60');
  await expect(page.getByLabel('Name', { exact: true })).toHaveValue('Renamed by a colleague');
  // Nothing of this person's is unsaved, so leaving asks nothing.
  await page.getByRole('tab', { name: 'Tracking and consent' }).click();
  await expect(page.getByRole('radio', { name: 'Count clicks in total' })).toBeVisible();

  await page.goto(s.at(`delivery&panel=connections&open=${connection.id}`));
  await page.getByRole('button', { name: 'Replace', exact: true }).click();
  await page.getByLabel(/^Access key ID/).fill('AKIAE2ETEST000000003');
  await page.getByLabel(/^Secret access key/).fill(CREDENTIAL.secret);
  await s.api(`/connections/${connection.id}`, { name: 'Named by a colleague' }, 'PATCH');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByText('Credential ending in')).toContainText('0003');
  await expect(page.getByRole('heading', { name: 'Named by a colleague', level: 2, exact: true })).toBeVisible();
  expect((await s.api(`/connections/${connection.id}`)).name).toBe('Named by a colleague');
});

test('each act that fails says so where it was made, and keeps what was typed', async ({ page, request }) => {
  test.setTimeout(90_000);
  const s = await seed(request, 'Failures');
  const { connectionId, domainId } = await sending(s, 'failing.example.com');
  await s.api('/warmups', { domainId, firstVolume: 50, targetVolume: 5000, days: 14 });
  await signIn(page);
  const dialog = page.getByRole('dialog');
  // The server answers in its own words, or not at all.
  const broken = async (path: string, method = 'POST') => cut(page, path, method);
  await page.goto(s.at(`delivery&panel=connections&open=${connectionId}`));
  await broken('**/pause');
  await page.getByRole('button', { name: 'Pause' }).click();
  await dialog.getByRole('button', { name: 'Pause it' }).click();
  await expect(dialog.getByRole('alert')).toContainText('did not complete');
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await broken('**/connections/*', 'PATCH');
  await page.getByLabel('Name').fill('Another name');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('did not complete');
  await expect(page.getByLabel('Name')).toHaveValue('Another name');
  await page.getByLabel('Name').fill('Amazon SES');

  await broken('**/streams/*', 'PUT');
  await page.goto(s.at('delivery&panel=connections&open=stream-transactional'));
  await dialog.getByLabel('Connection').selectOption({ label: 'Amazon SES' });
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(dialog.getByRole('alert')).toContainText('did not complete');
  await page.goto(s.at('delivery&panel=limits'));
  await broken('**/warmups/*', 'PATCH');
  await page.getByRole('button', { name: 'End it' }).click();
  await dialog.getByRole('button', { name: 'End the plan' }).click();
  await expect(dialog.getByRole('alert')).toContainText('did not complete');

  await page.goto(s.at('settings&panel=general'));
  await broken(`**/email-databases/${s.databaseId}`, 'DELETE');
  await page.getByRole('button', { name: 'Delete' }).click();
  await dialog.getByLabel(/to confirm/).fill('Harbour mail');
  await dialog.getByRole('button', { name: 'Delete' }).click();
  await expect(dialog.getByRole('alert')).toContainText('No answer came, so it may be deleted already');
});

test('with the keyboard alone: a stream is moved, a domain resumed, events set up again, and the keyboard keeps its place', async ({ page, request }) => {
  test.setTimeout(90_000);
  const s = await seed(request, 'Keyboard');
  const { connectionId, domainId } = await sending(s, 'keys.example.com');
  await signIn(page);
  await page.goto(s.at('delivery&panel=connections'));
  const change = page.getByRole('button', { name: 'Change what transactional messages use' });
  await change.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('dialog').getByLabel('Connection')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(change).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('dialog').getByLabel('Connection')).toBeFocused();
  await page.keyboard.type('Amazon');
  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');
  await page.keyboard.press('Enter');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(change).toBeFocused();
  await expect(page.getByTestId('stream-row').filter({ hasText: 'Transactional' })).toContainText('Amazon SES');

  await page.goto(s.at(`delivery&panel=connections&open=${connectionId}`));
  await page.getByRole('button', { name: 'Set up again' }).focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('button', { name: 'Leave it as it is' })).toBeFocused();
  await page.getByRole('button', { name: 'Create them at Amazon SES' }).focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('heading', { name: 'News of your messages' })).toBeFocused();

  const sql = new Client({ connectionString: `postgresql://inlet:inlet@127.0.0.1:5433/${E2E.database}` });
  await sql.connect();
  await sql.query(`update email_domains set bulk_paused_at = now(), bulk_pause_reason = 'Outlook refused it.' where id = $1`, [domainId]);
  await sql.end();
  await page.goto(s.at(`delivery&panel=domains&open=${domainId}`));
  await page.getByRole('button', { name: 'Resume' }).focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('heading', { name: 'keys.example.com', level: 2 })).toBeFocused();
});

test('somebody of whom only a fingerprint is kept is lifted by typing the address, at the provider too', async ({ page, request }) => {
  const s = await seed(request, 'Fingerprint');
  ses.suppressed = [{ EmailAddress: 'stranger@example.com', Reason: 'BOUNCE', LastUpdateTime: Date.now() / 1_000 - 86_400 }];
  const { id } = await connect(s);
  await expect.poll(async () => (await s.api(`/connections/${id}`)).suppressionList.readAt, { timeout: 45_000 }).not.toBeNull();
  await signIn(page);
  await page.goto(s.at('people&panel=suppressions'));
  await expect(page.getByText('1 more address receives nothing and cannot be listed')).toBeVisible();
  await page.getByRole('button', { name: 'Lift one by its address' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Address').fill('stranger@example.com');
  await dialog.getByRole('checkbox', { name: 'Also remove it from your mail provider’s own list' }).click();
  await dialog.getByRole('button', { name: 'Lift the suppression' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByText('cannot be listed')).toHaveCount(0);
  expect(ses.suppressed).toEqual([]);
});

test('every screen, in both themes, wide and on a phone', async ({ page, request }) => {
  test.setTimeout(240_000);
  const s = await seed(request, 'Screens');
  await signIn(page);
  const screens = async (all: [string, string][]) => {
    for (const { theme, width } of [{ theme: 'light', width: 1440 }, { theme: 'dark', width: 1440 }, { theme: 'light', width: 390 }, { theme: 'dark', width: 390 }, { theme: 'light', width: 1920 }]) {
      await page.setViewportSize({ width, height: 900 });
      await page.evaluate((value) => localStorage.setItem('inlet-theme', value), theme);
      for (const [name, search] of all) {
        await page.goto(s.at(search));
        await page.waitForLoadState('networkidle');
        await expect(page.locator('main .animate-pulse')).toHaveCount(0);
        if (name === 'connection-new') await page.getByRole('radio', { name: 'Amazon SES' }).click();
        if (name === 'health') await page.getByTestId('by-domain').getByRole('button').first().click();
        expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), `${name} at ${width}`).toBeLessThanOrEqual(0);
        const unnamed = await page.evaluate(() =>
          [...document.querySelectorAll('main input, main select, main textarea, main button')]
            .filter((one) => !(one as HTMLInputElement).labels?.length && !one.getAttribute('aria-label') && !one.getAttribute('aria-labelledby') && !one.textContent?.trim() && !one.hasAttribute('aria-hidden'))
            .map((one) => one.outerHTML.slice(0, 200)),
        );
        expect(unnamed, name).toEqual([]);
        await page.screenshot({ path: test.info().outputPath(`${width}-${theme}-${name}.png`), fullPage: true, animations: 'disabled' });
      }
    }
  };
  await screens([['first-run', 'delivery'], ['connection-new', 'delivery&panel=connections&open=new-connection']]);

  const { connectionId, domainId, senderId } = await sending(s, 'screens.example.com');
  const waiting = await s.api('/domains', { connectionId, domain: 'a-rather-long-name-of-a-domain.screens.example.com' });
  await s.api('/streams/transactional', { connectionId, defaultSenderId: senderId }, 'PUT');
  await s.api('/streams/marketing', { connectionId, defaultSenderId: senderId }, 'PUT');
  const plan = await s.api('/warmups', { domainId, firstVolume: 50, targetVolume: 5000, days: 14 });
  const webhook = await s.api('/webhooks', { name: 'CRM', url: `${E2E.webhookOrigin}/crm`, events: ['contact.created', 'message.bounced'] });
  await s.api('/contacts', { address: 'ada@example.com', userId: 'user_1' });
  await s.api(`/webhooks/${webhook.id}/test`, {});
  // A month of mail, which no test has the time to send: the counters it would leave.
  const sql = new Client({ connectionString: `postgresql://inlet:inlet@127.0.0.1:5433/${E2E.database}` });
  await sql.connect();
  for (const [dimension, value] of [['total', ''], ['sender_domain', 'screens.example.com']]) {
    await sql.query(
      `insert into email_counters (email_database_id, dimension, value, day, stream, sending_kind, attempted, accepted, delivered, bounced_hard, complained)
       values ($1, $2, $3, current_date - 3, 'transactional', 'transactional', 4200, 4200, 4080, 90, 6)`,
      [s.databaseId, dimension, value],
    );
  }
  await sql.query(`update email_warmups set day = 5, day_sent = 120 where id = $1`, [plan.id]);
  await sql.query(
    `insert into email_incidents (id, email_database_id, kind, subject, figures, opened_at, closed_at) values
       ($2, $1, 'guard', 'transactional bounces', '{"measure":"bounces","count":90,"messages":4200,"limitPercent":2}', now() - interval '3 hours', null),
       ($3, $1, 'connection', $4, '{"connection":"Amazon SES","code":"sending_paused","message":"AWS has paused the sending of this account."}', now() - interval '6 days', now() - interval '5 days')`,
    [s.databaseId, `inc_${randomUUID().slice(0, 12)}`, `inc_${randomUUID().slice(0, 12)}`, connectionId],
  );
  await sql.end();
  await page.goto(s.at('delivery'));
  await expect(page.getByTestId('score')).toContainText('of 100');
  await expect(page.getByTestId('score')).toContainText('90 of 4,200 accepted messages bounced for good');
  await expect(page.getByTestId('incidents-open')).toContainText('Too many receipts are refused for good');
  await expect(page.getByTestId('ledger')).toContainText('Harmful');
  await expect(page.getByRole('link', { name: 'Open Google Postmaster Tools' })).toHaveAttribute('href', 'https://postmaster.google.com/');
  await screens([
    ['health', 'delivery'],
    ['connections', 'delivery&panel=connections'],
    ['connection', `delivery&panel=connections&open=${connectionId}`],
    ['domains', 'delivery&panel=domains'],
    ['domain', `delivery&panel=domains&open=${domainId}`],
    ['domain-waiting', `delivery&panel=domains&open=${waiting.id}`],
    ['domain-new', 'delivery&panel=domains&open=new-domain'],
    ['inspect', 'delivery&panel=domains&open=inspect-domain'],
    ['sender', `delivery&panel=domains&open=${senderId}`],
    ['limits', 'delivery&panel=limits'],
    ['warmup-new', 'delivery&panel=limits&open=new-warmup'],
    ['tracking', 'settings&panel=tracking'],
    ['keys', 'settings&panel=keys'],
    ['webhooks', 'settings&panel=webhooks'],
    ['webhook', `settings&panel=webhooks&open=${webhook.id}`],
    ['notifications', 'settings&panel=notifications'],
    ['activity', 'settings&panel=activity'],
  ]);
});
