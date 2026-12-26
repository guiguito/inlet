import { randomUUID } from 'node:crypto';
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { E2E } from '../env';

/**
 * The people of an email database in the browser (Email PRD 8.1, 6.2 to 6.5, 6.10): each journey of a
 * Creator or an Admin against the real server and its worker, what a Viewer sees, and every screen in both
 * themes at 1440 and 390 pixels, where none may scroll sideways. The pictures are left in the output directory.
 */

async function signIn(page: Page) {
  await page.goto('/sign-in');
  await page.getByLabel('Email').fill(E2E.adminEmail);
  await page.getByLabel('Password').fill(E2E.adminPassword);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('heading', { name: 'Projects' })).toBeVisible();
}

type Seeded = { projectId: string; databaseId: string; listId: string; api: <T = Record<string, unknown>>(path: string, body?: unknown) => Promise<T>; address: (search: string) => string };

async function seed(request: APIRequestContext, name: string): Promise<Seeded> {
  await request.post('/v1/auth/sign-in', { data: { email: E2E.adminEmail, password: E2E.adminPassword } });
  const projectId = (await (await request.post('/v1/projects', { data: { name: `${name} ${Date.now()}` } })).json()).id as string;
  const databaseId = (await (await request.post(`/v1/projects/${projectId}/email-databases`, { data: { name: 'Harbour mail' } })).json()).id as string;
  const api: Seeded['api'] = async (path, body) => {
    const at = `/v1/email-databases/${databaseId}${path}`;
    const response = body === undefined ? await request.get(at) : await request.post(at, { data: body });
    expect(response.ok(), `${path}: ${await response.text()}`).toBe(true);
    return response.json();
  };
  const { lists } = await api<{ lists: { id: string }[] }>('/lists');
  return { projectId, databaseId, listId: lists[0]!.id, api, address: (search) => `/email-databases/${databaseId}?tab=people${search}` };
}

const agreed = { list: 'product-updates', consent: 'Sign-up form, 2025' };
const row = (page: Page, text: string) => page.getByTestId('contact-row').filter({ hasText: text });

test.use({ viewport: { width: 1440, height: 900 } });

test('adds a contact, edits it, and is told who already has an address or a user ID', async ({ page, request }) => {
  const s = await seed(request, 'People');
  await signIn(page);
  await page.goto(`/email-databases/${s.databaseId}`);
  // Empty, it says how to begin, and offers no public page: that is for a later release.
  await expect(page.getByText('No contacts yet')).toBeVisible();
  await expect(page.getByRole('link', { name: 'Import a CSV' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Share a subscribe page' })).toBeVisible();

  await page.getByRole('button', { name: 'Add a contact' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Address').fill('ada@nowhere');
  await dialog.getByRole('button', { name: 'Add the contact' }).click();
  await expect(dialog.getByRole('alert')).toBeVisible();
  await dialog.getByLabel('Address').fill('Ada@Example.com');
  await dialog.getByLabel('First name').fill('Ada');
  await dialog.getByLabel('User ID').fill('user_1');
  await dialog.getByLabel('Tags').fill('beta,');
  await dialog.getByLabel('Subscribe to').selectOption({ label: 'Product updates' });
  await dialog.getByRole('radio', { name: 'They agreed already' }).click();
  // A consent that is not stated is no consent.
  await expect(dialog.getByRole('button', { name: 'Add the contact' })).toBeDisabled();
  await dialog.getByLabel('Where did they agree?').fill('Ticked at checkout');
  await dialog.getByRole('button', { name: 'Add the contact' }).click();

  // On the contact, with the proof behind its subscription.
  const contact = page.getByTestId('contact-page');
  await expect(contact.getByRole('heading', { name: 'Ada@example.com' })).toBeFocused();
  const updates = contact.getByTestId('subscription').filter({ hasText: 'Product updates' });
  await expect(updates.getByText('Subscribed', { exact: true }).first()).toBeVisible();
  await updates.getByText('1 record').click();
  await expect(updates.getByText('Ticked at checkout')).toBeVisible();
  await expect(updates.getByText(/By hand, Operator/)).toBeVisible();

  // Fields, an attribute of each type, a tag.
  await contact.getByRole('button', { name: 'Edit' }).click();
  await contact.getByLabel('Company').fill('Analytical Engines');
  await contact.getByLabel('Language').fill('fr-ca');
  await expect(contact.getByText('Canadian French')).toBeVisible();
  await contact.getByRole('button', { name: 'Add an attribute' }).click();
  await contact.getByLabel('Attribute name').fill('plan');
  await contact.getByLabel('Value of plan').fill('pro');
  await contact.getByRole('button', { name: 'Add an attribute' }).click();
  await contact.getByLabel('Attribute name').nth(1).fill('seats');
  await contact.getByLabel('Type of seats').selectOption('number');
  await expect(contact.getByText('seats needs a number.')).toBeVisible();
  await contact.getByLabel('Value of seats').fill('5');
  await contact.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByText('Contact saved.')).toBeVisible();
  await expect(contact.getByText('Canadian French (fr-CA)')).toBeVisible();
  const { contacts } = await s.api<{ contacts: { id: string; attributes: unknown }[] }>('/contacts/search', { search: 'ada' });
  expect(contacts[0]!.attributes).toEqual({ plan: 'pro', seats: 5 });

  // Added again, it is shown and not written over.
  const other = (await s.api<{ contact: { id: string } }>('/contacts', { address: 'grace@example.com', userId: 'user_2' })).contact.id;
  await page.getByRole('button', { name: 'Contacts', exact: true }).click();
  await expect(row(page, 'grace@example.com')).toBeVisible();
  await page.getByRole('button', { name: 'Add a contact' }).click();
  await dialog.getByLabel('Address').fill('GRACE@example.com');
  await dialog.getByLabel('First name').fill('Somebody else');
  await dialog.getByRole('button', { name: 'Add the contact' }).click();
  await expect(dialog.getByRole('alert')).toContainText('This is a contact already: grace@example.com');
  await dialog.getByRole('link', { name: 'grace@example.com' }).click();
  await expect(contact.getByRole('heading', { name: 'grace@example.com' })).toBeVisible();
  expect((await s.api<{ firstName: string | null }>(`/contacts/${other}`)).firstName).toBeNull();

  // An address another contact has: named, linked, and nothing merged.
  await contact.getByRole('button', { name: 'Change the address' }).click();
  await expect(dialog.getByText(/What they left, a complaint/)).toBeVisible();
  await dialog.getByLabel('New address').fill('ada@example.com');
  await dialog.getByRole('button', { name: 'Change the address' }).click();
  await expect(dialog.getByRole('alert')).toContainText('Another contact has this address.');
  await expect(dialog.getByRole('link', { name: 'Ada@example.com' })).toBeVisible();
  await dialog.getByLabel('New address').fill('grace@new.example');
  await dialog.getByRole('button', { name: 'Change the address' }).click();
  await expect(contact.getByRole('heading', { name: 'grace@new.example' })).toBeVisible();

  // A user ID another contact has: named, and taken only when asked.
  await contact.getByRole('button', { name: 'Edit' }).click();
  await contact.getByLabel('User ID').fill('user_1');
  await contact.getByRole('button', { name: 'Save' }).click();
  await expect(contact.getByRole('alert')).toContainText('Another contact has this user ID.');
  await expect(contact.getByRole('link', { name: 'Ada@example.com' })).toBeVisible();
  await contact.getByRole('button', { name: 'Take the user ID from them' }).click();
  await expect(contact.getByRole('button', { name: 'Edit' })).toBeVisible();
  expect((await s.api<{ userId: string }>(`/contacts/${other}`)).userId).toBe('user_1');
});

test('takes off, records that somebody left, stops writing to them and lifts it, records a refusal and deletes', async ({ page, request }) => {
  const s = await seed(request, 'Consent');
  const { contact } = await s.api<{ contact: { id: string } }>('/contacts', { address: 'ada@example.com', userId: 'user_9', subscriptions: [agreed] });
  await signIn(page);
  await page.goto(s.address(`&open=${contact.id}`));
  const updates = page.getByTestId('subscription').filter({ hasText: 'Product updates' });
  const dialog = page.getByRole('dialog');

  // Taken off is a correction, and can be put back.
  await updates.getByRole('button', { name: 'Change Product updates' }).click();
  await page.getByRole('menuitem', { name: 'Take them off' }).click();
  await expect(dialog).toContainText('You can put them back.');
  await dialog.getByRole('button', { name: 'Take them off' }).click();
  await expect(page.getByText('Not on it')).toBeVisible();
  await page.getByRole('button', { name: 'Subscribe to a list' }).click();
  await dialog.getByLabel('List').selectOption({ label: 'Product updates' });
  await dialog.getByRole('button', { name: 'Subscribe' }).click();
  await expect(updates.getByText('Waiting for confirmation').first()).toBeVisible();

  // Left is the person's own act: there is no way to put them back, only to ask.
  await updates.getByRole('button', { name: 'Change Product updates' }).click();
  await page.getByRole('menuitem', { name: 'Record that they left' }).click();
  await expect(dialog).toContainText('Only they can come back');
  await dialog.getByRole('button', { name: 'Record that they left' }).click();
  await expect(updates.getByText('Unsubscribed', { exact: true }).first()).toBeVisible();
  await updates.getByRole('button', { name: 'Change Product updates' }).click();
  await expect(page.getByRole('menuitem')).toHaveText([/^Ask them to come back/]);
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('contact-timeline').getByText('Product updates: unsubscribed')).toBeVisible();

  await page.getByRole('button', { name: 'Stop writing to them' }).click();
  await dialog.getByLabel('Note (optional)').fill('Asked by phone');
  await dialog.getByRole('button', { name: 'Stop writing to them' }).click();
  await expect(page.getByText('Asked by phone')).toBeVisible();
  await page.getByRole('button', { name: /^Lift stopped by your team/ }).click();
  await dialog.getByRole('button', { name: 'Lift the suppression' }).click();
  await expect(page.getByText('Not suppressed')).toBeVisible();

  await page.getByRole('button', { name: 'Record their choice' }).click();
  await dialog.getByRole('radio', { name: 'They refuse' }).click();
  await dialog.getByRole('button', { name: 'Record it' }).click();
  await expect(page.getByText('Individual tracking: refused').first()).toBeVisible();
  await expect(page.getByRole('button', { name: 'Record their choice' })).toHaveCount(0);

  const download = page.waitForEvent('download');
  await page.getByRole('link', { name: 'Export all of it' }).click();
  expect((await download).suggestedFilename()).toContain(contact.id);

  await page.getByRole('button', { name: 'Delete' }).click();
  await expect(dialog).toContainText('The lists they left and their suppressions are remembered');
  await expect(dialog.getByRole('button', { name: 'erase them instead' })).toBeVisible();
  await dialog.getByRole('button', { name: 'Delete the contact' }).click();
  await expect(page.getByText('No contacts yet')).toBeVisible();
  // Added again, they are still gone.
  const back = await request.post(`/v1/email-databases/${s.databaseId}/contacts`, { data: { address: 'ada@example.com', subscriptions: [agreed] } });
  expect((await back.json()).error.code).toBe('contact_unsubscribed');
});

test('imports a CSV with statuses: explains a word, warns of a column that is not read, follows it and shows the refusals', async ({ page, request }) => {
  const s = await seed(request, 'Import');
  await s.api('/contacts', { address: 'gone@example.com', subscriptions: [agreed] });
  await s.api(`/lists/${s.listId}/subscriptions`, { address: 'gone@example.com', state: 'unsubscribed' });
  await signIn(page);
  await page.goto(s.address('&panel=lists'));
  await page.getByRole('link', { name: 'Product updates' }).click();
  await page.getByRole('link', { name: 'Import people to it' }).click();

  const csv = ['E-mail;First name;State;Seats', 'ada@example.com;Ada;actif;5', '"bob@example.com";"Bob; Jr";parti;3', 'gone@example.com;Zoé;actif;1', 'nobody;No;actif;1'].join('\n');
  await page.getByLabel('CSV file').setInputFiles({ name: 'people.csv', mimeType: 'text/csv', buffer: Buffer.from(csv) });
  await page.getByRole('button', { name: 'Read the file' }).click();

  // Proposed from the names. "State" holds words nobody knows: it is not read, and that is said twice.
  const column = (name: string) => page.getByTestId('import-column').filter({ hasText: name });
  await expect(page.getByLabel('What E-mail becomes')).toHaveValue('address');
  await expect(page.getByLabel('What First name becomes')).toHaveValue('firstName');
  await expect(page.getByLabel('What State becomes')).toHaveValue('');
  await expect(column('State').getByText('If it says who left or bounced, choose Status.')).toBeVisible();
  // The list it came from is proposed, so everybody would be subscribed to it.
  await expect(page.getByLabel('Subscribe them to')).toHaveValue(s.listId);
  await expect(page.getByRole('note')).toContainText('Everybody in this file will be subscribed to Product updates');
  await expect(page.getByRole('note')).toContainText('State is not read');

  await page.getByLabel('What State becomes').selectOption('status');
  await expect(page.getByRole('note')).toHaveCount(0);
  const start = page.getByRole('button', { name: 'Import 4 lines' });
  await expect(page.getByText('Say what each status means.')).toBeVisible();
  await expect(start).toBeDisabled();
  await page.getByLabel('Meaning of actif').selectOption('subscribed');
  await page.getByLabel('Meaning of parti').selectOption('unsubscribed');
  await page.getByLabel('What Seats becomes').selectOption('attribute');
  await expect(page.getByLabel('Attribute for Seats')).toHaveValue('seats');
  await page.getByLabel('Type of Seats').selectOption('number');
  await expect(page.getByText('Say where these people agreed.')).toBeVisible();
  await page.getByLabel('Where did they agree?').fill('Our former tool, double opt-in');
  await page.getByLabel('Tag them all (optional)').fill('import-december');
  await page.keyboard.press('Enter');
  await start.click();

  const figure = (name: string) => page.getByTestId(`import-${name}`);
  await expect(page.getByText('Done', { exact: true })).toBeVisible({ timeout: 20_000 });
  await expect(figure('created')).toContainText('2');
  await expect(figure('updated')).toContainText('1');
  await expect(figure('refused')).toContainText('1');
  await expect(figure('left-as-they-were')).toContainText('1');
  const problems = page.getByTestId('import-problem');
  await expect(problems.filter({ hasText: 'Refused' })).toContainText('5');
  await expect(problems.filter({ hasText: 'Imported without it' })).toContainText('This person left, and only they can come back.');
  // Nothing the file held is repeated there.
  await expect(page.getByText('nobody', { exact: true })).toHaveCount(0);
  const { lists } = await s.api<{ lists: { counts: unknown }[] }>('/lists');
  expect(lists[0]!.counts).toEqual({ subscribed: 1, pending: 0, unsubscribed: 2 });

  await page.getByRole('link', { name: 'See the contacts tagged import-december' }).click();
  await expect(page.getByTestId('contact-row')).toHaveCount(3);
  await expect(row(page, 'bob@example.com')).toContainText('Bob; Jr');
  await page.getByRole('link', { name: 'Past imports' }).click();
  await expect(page.getByTestId('import-row')).toContainText('people.csv');
  await expect(page.getByTestId('import-row')).toContainText('Finished');
});

test('an import asks its people to confirm, with the number', async ({ page, request }) => {
  test.setTimeout(90_000);
  const s = await seed(request, 'Import that writes');
  const dialog = page.getByRole('dialog');
  await signIn(page);
  const begin = async (rows: string) => {
    await page.goto(s.address(`&open=import&to=${s.listId}`));
    await page.getByRole('tab', { name: 'Paste rows' }).click();
    await page.getByRole('textbox').first().fill(rows);
    await page.getByRole('button', { name: /^Read the/ }).click();
    await expect(page.getByRole('radio', { name: 'They agreed already' })).toBeChecked();
  };
  const messages = async (sendingKind: string) => (await s.api<{ messages: { sendingKind: string }[] }>('/messages/search', {})).messages.filter((one) => one.sendingKind === sendingKind).length;

  await begin('email\none@example.com\ntwo@example.com');
  await page.getByRole('radio', { name: 'Ask each of them to confirm' }).click();
  await page.getByRole('button', { name: 'Import 2 lines' }).click();
  await expect(dialog).toContainText('Send a message to 2 people?');
  expect(await messages('confirmation')).toBe(0);
  // Its answer is lost: the page follows the import that began, and offers no second one.
  let lost = false;
  await page.route(/\/start$/, async (route) => (lost ? route.fallback() : ((lost = true), await route.fetch(), route.abort())));
  await dialog.getByRole('button', { name: 'Import, and ask 2 people' }).click();
  await expect(page.getByTestId('import-page')).toContainText('Done', { timeout: 20_000 });
  await expect(dialog).toHaveCount(0);
  await expect.poll(() => messages('confirmation')).toBe(2);

  // A welcome is offered where the list has one, off, and only beside a stated consent.
  await begin('email\nthree@example.com\nfour@example.com\none@example.com');
  await expect(page.getByRole('switch', { name: 'Send them the welcome message' })).toHaveCount(0);
  await request.patch(`/v1/email-databases/${s.databaseId}/lists/${s.listId}`, { data: { doubleOptIn: false } });
  for (const { id } of (await s.api<{ senders: { id: string }[] }>('/senders')).senders) await request.patch(`/v1/email-databases/${s.databaseId}/senders/${id}`, { data: { postalAddress: '1 Quay Street, Brest' } });
  expect((await request.patch(`/v1/email-databases/${s.databaseId}/lists/${s.listId}`, { data: { welcomeOn: true } })).ok()).toBe(true);
  await begin('email\nthree@example.com\nfour@example.com\none@example.com');
  const welcome = page.getByRole('switch', { name: 'Send them the welcome message' });
  await expect(welcome).not.toBeChecked();
  await page.getByLabel('Where did they agree?').fill('Sign-up form, 2025');
  await welcome.click();
  await page.getByRole('button', { name: 'Import 3 lines' }).click();
  await expect(dialog).toContainText('Send a message to 3 people?');
  await dialog.getByRole('button', { name: 'Import, and welcome 3 people' }).click();
  await expect(page.getByTestId('import-page')).toContainText('Done', { timeout: 20_000 });
  await expect.poll(() => messages('welcome')).toBe(3);

  // The same of a bulk action.
  await s.api('/contacts', { address: 'five@example.com', tags: { add: ['old'] } });
  await s.api('/contacts', { address: 'six@example.com', tags: { add: ['old'] } });
  await page.goto(s.address('&tag=old'));
  await expect(page.getByTestId('contact-row')).toHaveCount(2);
  await page.getByTestId('contact-row').first().getByRole('checkbox').click();
  await page.getByTestId('contact-row').last().getByRole('checkbox').click();
  await page.getByRole('button', { name: 'Change them' }).click();
  await page.getByRole('menuitem', { name: 'Subscribe to a list' }).click();
  await dialog.getByLabel('List').selectOption({ label: 'Product updates' });
  await dialog.getByLabel('Where did they agree?').fill('Sign-up form, 2024');
  await expect(dialog.getByRole('button', { name: 'Subscribe 2 contacts' })).toBeEnabled();
  await dialog.getByRole('switch', { name: 'Send them the welcome message' }).click();
  await dialog.getByRole('button', { name: 'Subscribe them, and welcome 2 people' }).click();
  await expect(dialog).toContainText('Finished.');
  await expect.poll(() => messages('welcome')).toBe(5);
});

test('a segment of what an app reported, and of who received one campaign, is written on the page', async ({ page, request }) => {
  const s = await seed(request, 'Events in segments');
  for (const [address, times] of [['ada@example.com', 2], ['bob@example.com', 1], ['cy@example.com', 0]] as const) {
    await s.api('/contacts', { address });
    for (let n = 0; n < times; n += 1) await s.api('/events', { contact: { address }, name: 'order_paid', params: { total: 40 + n } });
  }
  await signIn(page);
  await page.goto(s.address('&panel=segments&open=new-segment'));
  await page.getByLabel('Name', { exact: true }).fill('Buyers');
  const rule = page.getByTestId('segment-rule').first();
  await rule.getByLabel('Field').selectOption({ label: 'What your app reported' });
  await rule.getByLabel('Event', { exact: true }).fill('order_paid');
  await expect(page.getByTestId('segment-total')).toHaveText('2 contacts');
  await rule.getByLabel('At least so many times').fill('2');
  await expect(page.getByTestId('segment-total')).toHaveText('1 contact');
  await page.getByRole('button', { name: 'Create the segment' }).click();
  await expect(page.getByRole('heading', { name: 'Buyers' })).toBeVisible();
  const [made] = (await s.api<{ segments: { id: string; definition: { groups: { rules: unknown[] }[] } }[] }>('/segments')).segments;
  expect(made!.definition.groups[0]!.rules).toEqual([{ field: 'event', name: 'order_paid', operator: 'performed', days: 30, times: 2 }]);
  await page.reload();
  await expect(rule.getByLabel('Event', { exact: true })).toHaveValue('order_paid');
  await expect(rule.getByLabel('At least so many times')).toHaveValue('2');
  // A name nobody reported is said, and so is one that cannot be.
  await rule.getByLabel('Event', { exact: true }).fill('order_payed');
  await expect(rule).toContainText('No event of this name was ever reported');

  // One campaign alone, by its name.
  const { senders } = await s.api<{ senders: { id: string }[] }>('/senders');
  for (const { id } of senders) expect((await request.patch(`/v1/email-databases/${s.databaseId}/senders/${id}`, { data: { postalAddress: '1 Quay Street, 29200 Brest, France' } })).ok()).toBe(true);
  await s.api('/contacts', { address: 'ada@example.com', subscriptions: [agreed] });
  const campaign = await s.api<{ id: string }>('/campaigns', { name: 'Offline mode', listId: s.listId, content: { en: { format: 'blocks', subject: 'Offline mode', preheader: '', blocks: [{ type: 'text', text: 'It works without a network.' }] } } });
  await s.api('/campaigns', { name: 'Still a draft', listId: s.listId });
  await s.api(`/sendings/${campaign.id}/send`, { confirmRecipientCount: 1 });
  await expect.poll(async () => (await s.api<{ startedAt: string | null }>(`/campaigns/${campaign.id}`)).startedAt).not.toBeNull();
  await page.reload();
  await rule.getByLabel('Field').selectOption({ label: 'Marketing messages' });
  await rule.getByLabel('Condition').selectOption({ label: 'reached a goal' });
  await rule.getByLabel('Of which messages').selectOption({ label: 'Offline mode' });
  // One that has not begun has reached nobody, and the server refuses it.
  await expect(rule.getByLabel('Of which messages').getByRole('option', { name: 'Still a draft' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Save the segment' }).click();
  await expect(page.getByText('Segment saved.')).toBeVisible();
  expect((await s.api<{ definition: { groups: { rules: unknown[] }[] } }>(`/segments/${made!.id}`)).definition.groups[0]!.rules).toEqual([{ field: 'engagement', operator: 'reached_goal', days: 30, sending: campaign.id }]);

  // On the timeline of the contact.
  const { contacts } = await s.api<{ contacts: { id: string }[] }>('/contacts/search', { search: 'ada' });
  await page.goto(s.address(`&open=${contacts[0]!.id}`));
  await expect(page.getByTestId('contact-timeline')).toContainText('order_paid');
  await expect(page.getByTestId('contact-timeline')).toContainText('total: 41');
});

test('finds contacts, pages through them, and changes those a filter matches with the exact number', async ({ page, request }) => {
  const s = await seed(request, 'Bulk');
  const people = Array.from({ length: 612 }, (_, i) => ({ address: `p${String(i).padStart(3, '0')}@example.com`, firstName: i === 7 ? 'Grace' : 'P', attributes: { seats: i }, tags: { add: i < 600 ? ['beta'] : ['other'] } }));
  await s.api('/contacts/batch', { contacts: people });
  await s.api('/contacts', { address: 'p003@example.com', subscriptions: [agreed] });
  await s.api(`/lists/${s.listId}/subscriptions`, { address: 'p003@example.com', state: 'unsubscribed' });
  await signIn(page);
  await page.goto(s.address(''));
  await expect(page.getByText('1 to 50 of 612')).toBeVisible();

  // The search stays out of the address, which reaches logs; the way back finds it again.
  await page.getByLabel('Search contacts').fill('grace');
  await expect(page.getByTestId('contact-row')).toHaveCount(1);
  expect(page.url()).not.toContain('grace');
  await page.getByRole('link', { name: 'p007@example.com' }).click();
  await expect(page.getByRole('heading', { name: 'p007@example.com' })).toBeVisible();
  await page.getByRole('button', { name: 'Contacts', exact: true }).click();
  await expect(page.getByLabel('Search contacts')).toHaveValue('grace');
  await expect(page.getByTestId('contact-row')).toHaveCount(1);
  await page.getByLabel('Search contacts').fill('');

  await page.getByRole('group', { name: 'Filters' }).getByLabel('Tag').fill('beta');
  await page.keyboard.press('Enter');
  await expect(page.getByText('1 to 50 of 600')).toBeVisible();
  // Every page, to the last.
  const next = page.getByRole('button', { name: 'Next' });
  for (let from = 51; from <= 551; from += 50) {
    await next.click();
    await expect(page.getByText(`${from} to ${from + 49} of 600`)).toBeVisible();
  }
  await expect(next).toBeDisabled();
  await page.getByRole('button', { name: 'Previous' }).click();
  await expect(page.getByText('501 to 550 of 600')).toBeVisible();

  // A few, then all that match. The number is that of the server, on the button.
  await page.getByTestId('contact-row').first().getByRole('checkbox').click();
  const bar = page.getByRole('region', { name: 'Selection' });
  await expect(bar).toContainText('1 selected');
  await bar.getByRole('button', { name: 'Select all 600 that match' }).click();
  await bar.getByRole('button', { name: 'Change them' }).click();
  await page.getByRole('menuitem', { name: 'Subscribe to a list' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('List').selectOption({ label: 'Product updates' });
  await expect(dialog.getByRole('button', { name: 'Subscribe 600 contacts' })).toBeDisabled();
  await dialog.getByLabel('Where did they agree?').fill('Beta sign-up form');
  await dialog.getByRole('button', { name: 'Subscribe 600 contacts' }).click();
  await expect(dialog.getByRole('status')).toContainText('Finished.', { timeout: 30_000 });
  await expect(dialog.getByRole('status')).toContainText('599 subscribed, 1 left as they were.');
  await dialog.getByText('Who was left as they were').click();
  await expect(dialog.getByText('This person left, and only they can come back.')).toBeVisible();
  await dialog.getByRole('button', { name: 'Close' }).first().click();
  await expect(bar).toHaveCount(0);
  await expect(page.getByLabel('Search contacts')).toBeFocused();

  // The number moves between the count and the press: nothing is changed, and the new one is on the button.
  await page.getByTestId('contact-row').first().getByRole('checkbox').click();
  await bar.getByRole('button', { name: 'Select all 600 that match' }).click();
  await bar.getByRole('button', { name: 'Change them' }).click();
  await page.getByRole('menuitem', { name: 'Delete' }).click();
  await expect(dialog.getByRole('button', { name: 'Delete 600 contacts' })).toBeEnabled();
  await s.api('/contacts', { address: 'late@example.com', tags: { add: ['beta'] } });
  await dialog.getByRole('button', { name: 'Delete 600 contacts' }).click();
  await expect(dialog.getByRole('alert')).toContainText('The number has changed since you read it, and nothing was changed.');

  // Broken off between two batches, it says how far it went and goes on from there.
  let batches = 0;
  await page.route('**/contacts/bulk', (route) => (++batches === 2 ? route.abort() : route.continue()));
  await dialog.getByRole('button', { name: 'Delete 601 contacts' }).click();
  await expect(dialog.getByRole('status')).toContainText('Stopped after 500 of 601. The rest is untouched.', { timeout: 30_000 });
  await dialog.getByRole('button', { name: 'Go on with the other 101' }).click();
  await expect(dialog.getByRole('status')).toContainText('601 deleted.', { timeout: 30_000 });
  await expect(dialog.getByRole('status')).toContainText('Finished.');
  await dialog.getByRole('button', { name: 'Close' }).first().click();
  await expect(page.getByText('No contact matches')).toBeVisible();
  await page.getByRole('button', { name: 'Clear the search and the filters' }).click();
  await expect(page.getByText('1 to 12 of 12')).toBeVisible();
});

test('writes a segment with its count, is shown each mistake at its rule, uses it as a filter, copies and deletes it', async ({ page, request }) => {
  const s = await seed(request, 'Segments');
  await s.api('/contacts/batch', {
    contacts: Array.from({ length: 30 }, (_, i) => ({ address: `s${i}@example.com`, language: i % 2 ? 'fr' : 'en', attributes: { plan: i < 20 ? 'pro' : 'free', seats: i, renews_at: '2027-03-01T00:00:00Z' }, ...(i === 0 ? { tracking: { choice: 'granted', consent: 'Settings' } } : {}) })),
  });
  await signIn(page);
  await page.goto(s.address('&panel=segments'));
  await page.getByRole('link', { name: 'New segment' }).click();
  const rules = page.getByTestId('segment-rule');
  const total = page.getByTestId('segment-total');
  // Nothing typed yet is not a mistake.
  await expect(page.getByText('Fill in the rules to see who they select.')).toBeVisible();
  await expect(page.getByTestId('segment-editor').getByRole('alert')).toHaveCount(0);
  await rules.nth(0).getByLabel('Attribute').selectOption('plan');
  await rules.nth(0).getByLabel('Value').fill('pro');
  await expect(total).toHaveText('20 contacts');
  // Emptied, it says so in the words of this page, not in those of the API.
  await rules.nth(0).getByLabel('Value').fill('');
  await expect(rules.nth(0).getByRole('alert')).toContainText('use “is known” or “is not known”');
  await rules.nth(0).getByLabel('Value').fill('pro');
  await expect(total).toHaveText('20 contacts');

  // A number is compared as one, because that is what contacts hold.
  await page.getByRole('button', { name: 'Add a rule' }).click();
  await rules.nth(1).getByLabel('Attribute').selectOption('seats');
  await rules.nth(1).getByLabel('Condition').selectOption({ label: 'is at least' });
  await rules.nth(1).getByLabel('Value').fill('10');
  await expect(total).toHaveText('10 contacts');
  await page.getByLabel('How the rules combine').selectOption('any');
  await expect(total).toHaveText('30 contacts');
  await expect(page.getByTestId('segment-preview').getByRole('listitem')).toHaveCount(25);
  await page.getByLabel('How the rules combine').selectOption('all');

  await page.getByRole('button', { name: 'Add a group of rules' }).click();
  await rules.nth(2).getByLabel('Field').selectOption('language');
  await rules.nth(2).getByLabel('Condition').selectOption('one_of');
  await rules.nth(2).getByLabel('Values, one a line').fill('fr\nzz-nope');
  await expect(rules.nth(2).getByRole('alert')).toContainText('Give a language that exists');
  await expect(rules.nth(0).getByRole('alert')).toHaveCount(0);
  await page.getByLabel('Name', { exact: true }).fill('Pro, in French');
  await page.getByRole('button', { name: 'Create the segment' }).click();
  await expect(page.getByText('A rule above needs correcting before this can be saved.')).toBeVisible();
  await rules.nth(2).getByLabel('Values, one a line').fill('fr\nde');
  await expect(total).toHaveText('5 contacts');

  // What only the server knows comes back to its rule as well: messages are kept 13 months.
  await page.getByRole('button', { name: 'Add a rule' }).last().click();
  await rules.nth(3).getByLabel('Field').selectOption('engagement');
  await rules.nth(3).getByLabel('Condition').selectOption('not_clicked');
  await rules.nth(3).getByLabel('Days').fill('3000');
  await expect(rules.nth(3).getByRole('alert')).toContainText('Ask for at most');
  await rules.nth(3).getByLabel('Days').fill('90');
  await expect(page.getByText('1 of 30 accept individual tracking.')).toBeVisible();
  await expect(rules.nth(3).getByTestId('judged')).toContainText('This rule can judge 0 contacts.');
  await rules.nth(3).getByRole('button', { name: /^Remove/ }).click();
  await page.getByRole('button', { name: 'Create the segment' }).click();
  await expect(page.getByRole('heading', { name: 'Pro, in French' })).toBeVisible();
  await expect(total).toHaveText('5 contacts');
  await expect(page.getByRole('button', { name: 'Save the segment' })).toBeDisabled();

  await page.getByRole('button', { name: 'Duplicate' }).click();
  await expect(page.getByRole('heading', { name: 'Pro, in French (copy)' })).toBeVisible();
  await page.getByRole('button', { name: 'Delete' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Delete the segment' }).click();
  await expect(page.getByTestId('segment-row')).toHaveCount(1);
  await expect(page.getByTestId('segment-row')).toContainText('(plan is pro, and seats is at least 10), and language is one of fr or de');

  await page.getByRole('tab', { name: 'Contacts' }).click();
  await page.getByRole('group', { name: 'Filters' }).getByLabel('Segment').selectOption({ label: 'Pro, in French' });
  await expect(page.getByText('1 to 5 of 5')).toBeVisible();
});

test('keeps a rule it cannot show as it was written, and says so', async ({ page, request }) => {
  const s = await seed(request, 'Written by a program');
  await s.api('/contacts', { address: 'ada@example.com', attributes: { size: 3 } });
  await s.api('/contacts', { address: 'bob@example.com', attributes: { size: '3' } });
  const definition = { match: 'all', groups: [{ match: 'any', rules: [{ field: 'attribute', key: 'size', operator: 'one_of', value: [3, '3'] }, { field: 'createdAt', operator: 'before', value: '2026-01-01T10:30:00.250Z' }] }] };
  const { id } = await s.api<{ id: string }>('/segments', { name: 'Sizes', definition });
  await signIn(page);
  await page.goto(s.address(`&panel=segments&open=${id}`));
  await expect(page.getByTestId('segment-total')).toHaveText('2 contacts');
  await expect(page.getByText('Written through the API in a way this page cannot edit. It is kept as it is.')).toBeVisible();
  await page.getByLabel('Name', { exact: true }).fill('All sizes');
  await page.getByRole('button', { name: 'Save the segment' }).click();
  await expect(page.getByRole('heading', { name: 'All sizes' })).toBeVisible();
  expect((await s.api<{ definition: unknown }>(`/segments/${id}`)).definition).toEqual(definition);
});

test('leads from a contact to what the other databases hold of the same user', async ({ page, request }) => {
  const s = await seed(request, 'Links');
  const { contact } = await s.api<{ contact: { id: string } }>('/contacts', { address: 'ada@example.com', userId: 'user_77' });
  const create = async (type: string, data: Record<string, unknown>) => (await (await request.post(`/v1/projects/${s.projectId}/${type}-databases`, { data })).json()).id as string;
  const analyticsId = await create('analytics', { name: 'App usage', timezone: 'UTC' });
  const crashId = await create('crash', { name: 'App crashes' });
  const key = (await (await request.post(`/v1/projects/${s.projectId}/credentials`, { data: { type: 'publishable', label: 'app' } })).json()).secret as string;
  const headers = { authorization: `Bearer ${key}` };
  const common = { eventId: randomUUID(), timestamp: new Date().toISOString(), sdk: { name: 'inlet-sdk', version: '0.5.0' }, installationId: randomUUID() };
  const crash = await request.post(`/v1/crash-databases/${crashId}/reports`, { headers, data: { ...common, kind: 'exception', release: { version: '1.4.0' }, exception: { type: 'PaymentError', message: 'card declined', handled: false, frames: [{ function: 'pay', file: 'checkout.js', inApp: true }] }, user: { id: 'user_77' } } });
  expect(crash.status()).toBe(201);
  const event = { ...common, name: 'app_opened', userId: 'user_77', platform: 'web', app: { version: '1.4.0' } };
  await expect.poll(async () => (await request.post(`/v1/analytics-databases/${analyticsId}/batch`, { headers, data: { sentAt: new Date().toISOString(), events: [event] } })).status()).toBe(200);
  await expect.poll(async () => (await s.api<{ profiles: unknown[] }>(`/contacts/${contact.id}/links`)).profiles.length, { timeout: 20_000 }).toBe(1);

  await signIn(page);
  await page.goto(s.address(`&open=${contact.id}`));
  const links = page.getByTestId('contact-links');
  await expect(links.getByRole('link', { name: 'App usage' })).toBeVisible();
  await links.getByRole('link', { name: /PaymentError/ }).click();
  await expect(page).toHaveURL(new RegExp(`/crash-databases/${crashId}/groups/`));
  await page.goBack();
  await links.getByRole('link', { name: 'App usage' }).click();
  await expect(page.getByTestId('profile-user-id')).toContainText('user_77');
});

test('creates a list, warns of what no confirmation loses, and deletes it by its name', async ({ page, request }) => {
  const s = await seed(request, 'Lists');
  await signIn(page);
  await page.goto(s.address('&panel=lists'));
  await page.getByRole('link', { name: 'New list' }).click();
  await page.getByLabel('Name, in English').fill('Harbour notes');
  await page.getByRole('button', { name: 'Add a language' }).click();
  const french = page.getByTestId('translation');
  await french.getByLabel('Language code').fill('fr');
  await french.getByLabel('Name').fill('Nouvelles du port');
  await expect(page.getByRole('note')).toHaveCount(0);
  await page.getByRole('switch', { name: 'Ask for a confirmation' }).click();
  await expect(page.getByRole('note')).toContainText('no proof that an address belongs to the person');
  await page.getByRole('checkbox', { name: 'Product updates' }).click();
  await page.getByRole('button', { name: 'Create the list' }).click();
  await expect(page.getByRole('heading', { name: 'Harbour notes' })).toBeVisible();
  const { lists } = await s.api<{ lists: { id: string; key: string; translations: unknown; doubleOptIn: boolean; alsoSubscribeTo: string[] }[] }>('/lists');
  expect(lists[1]).toMatchObject({ key: 'harbour-notes', translations: { fr: { name: 'Nouvelles du port' } }, doubleOptIn: false, alsoSubscribeTo: [s.listId] });

  await s.api('/contacts', { address: 'ada@example.com', subscriptions: [{ list: 'harbour-notes' }] });
  await s.api('/segments', { name: 'Readers', definition: { groups: [{ rules: [{ field: 'list', list: 'harbour-notes', operator: 'equals', value: 'subscribed' }] }] } });
  await page.reload();
  await page.getByRole('button', { name: 'Delete' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('This ends the subscriptions of 1 person');
  await expect(dialog).toContainText('No sending uses it.');
  await expect(dialog).toContainText('1 segment names it and will stop working until you correct it: Readers.');
  await expect(dialog).toContainText('it does not remember the 0 people who left this one');
  await expect(dialog.getByRole('button', { name: 'Delete the list' })).toBeDisabled();
  await dialog.getByLabel(/to confirm/).fill('Harbour notes');
  await dialog.getByRole('button', { name: 'Delete the list' }).click();
  await expect(page.getByTestId('list-row')).toHaveCount(1);
  await page.getByRole('tab', { name: 'Segments' }).click();
  await expect(page.getByTestId('segment-row')).toContainText('Cannot be used');
  // Opened, the rule is still there to correct: it was not dropped, which would have widened the segment.
  await page.getByRole('link', { name: 'Readers' }).click();
  await expect(page.getByTestId('segment-rule').getByRole('alert')).toContainText('does not exist');
});

test('suppresses an address, finds it, imports others, and lifts a bounce only with the address repeated', async ({ page, request }) => {
  const s = await seed(request, 'Suppressions');
  await signIn(page);
  await page.goto(s.address('&panel=suppressions'));
  await expect(page.getByText('Nobody is suppressed')).toBeVisible();
  await page.getByRole('button', { name: 'Suppress an address' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Address').fill('ada@example.com');
  await dialog.getByLabel('Note (optional)').fill('A competitor');
  await dialog.getByRole('button', { name: 'Suppress the address' }).click();
  const rows = page.getByTestId('suppression-row');
  await expect(rows).toContainText('A competitor');

  await page.getByRole('link', { name: 'Import a CSV' }).click();
  await page.getByRole('tab', { name: 'Paste rows' }).click();
  await page.getByRole('textbox', { name: 'Rows' }).fill('address,reason,note\nada@example.com,bounced,Mailbox full for a year\nbob@example.com,unsubscribed,');
  await page.getByRole('button', { name: 'Read the file' }).click();
  await expect(page.getByLabel('Meaning of bounced')).toHaveValue('hard_bounce');
  await page.getByRole('button', { name: 'Import 2 addresses' }).click();
  await expect(page.getByText('Done', { exact: true })).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId('import-added')).toContainText('2');
  await page.getByRole('link', { name: 'See the suppressions' }).click();
  await expect(rows).toHaveCount(3);
  // Two reasons for one address: the weaker one is marked.
  await expect(rows.filter({ hasText: 'A competitor' })).toContainText('a stronger one applies');
  await expect(rows.filter({ hasText: 'bob@example.com' })).toContainText('Only they can come back');

  await page.getByLabel('Reason').selectOption('hard_bounce');
  await expect(rows).toHaveCount(1);
  await rows.getByRole('button', { name: /^Lift/ }).click();
  await expect(dialog).toContainText('harms the delivery of all your other mail');
  const lift = dialog.getByRole('button', { name: 'Lift the suppression' });
  await expect(lift).toBeDisabled();
  await dialog.getByLabel(/to confirm/).fill('ada@example.com');
  await lift.click();
  await expect(page.getByText('Lifted. The address stays suppressed: stopped by your team.')).toBeVisible();
  await page.getByLabel('Reason').selectOption('');
  await page.getByLabel('Search suppressions').fill('ada');
  await expect(rows).toHaveCount(1);
  expect(page.url()).not.toContain('ada');
});

test('a Viewer reads and exports, and is offered nothing they may not do', async ({ page, request, browser }) => {
  const s = await seed(request, 'Viewer');
  const { contact } = await s.api<{ contact: { id: string } }>('/contacts', { address: 'ada@example.com', firstName: 'Ada', subscriptions: [agreed] });
  await s.api('/suppressions', { address: 'bob@example.com' });
  const segment = await s.api<{ id: string }>('/segments', { name: 'Named Ada', definition: { groups: [{ rules: [{ field: 'firstName', operator: 'equals', value: 'Ada' }] }] } });
  const { token } = await s.api<{ token: string }>('/invitations', { role: 'viewer' });
  const guest = await browser.newContext({ baseURL: E2E.baseUrl, viewport: { width: 1440, height: 900 } });
  expect((await guest.request.post(`/v1/invitations/${token}/redeem`, { data: { email: `viewer-${Date.now()}@example.com`, password: 'a-long-enough-password' } })).status()).toBe(200);
  const theirs = await guest.newPage();
  await theirs.goto(s.address(''));
  await expect(row(theirs, 'ada@example.com')).toBeVisible();
  await expect(theirs.getByRole('checkbox')).toHaveCount(0);
  await expect(theirs.getByRole('button', { name: 'Add a contact' })).toHaveCount(0);
  await expect(theirs.getByRole('link', { name: 'Import a CSV' })).toHaveCount(0);
  await theirs.getByRole('button', { name: 'Export' }).click();
  const download = theirs.waitForEvent('download');
  await theirs.getByRole('menuitem', { name: /^CSV/ }).click();
  expect((await download).suggestedFilename()).toContain('contacts');

  await theirs.goto(s.address(`&open=${contact.id}`));
  await expect(theirs.getByTestId('subscription')).toContainText('Subscribed');
  await expect(theirs.getByRole('link', { name: 'Export all of it' })).toBeVisible();
  for (const name of ['Edit', 'Delete', 'Change the address', 'Subscribe to a list', 'Change Product updates', 'Stop writing to them', 'Record their choice']) await expect(theirs.getByRole('button', { name })).toHaveCount(0);

  await theirs.goto(s.address(`&panel=lists&open=${s.listId}`));
  await expect(theirs.getByLabel('Name, in English')).toBeDisabled();
  await expect(theirs.getByText('A Creator or Admin changes lists.')).toBeVisible();
  await expect(theirs.getByRole('button', { name: /Delete|Save/ })).toHaveCount(0);

  await theirs.goto(s.address(`&panel=segments&open=${segment.id}`));
  await expect(theirs.getByTestId('segment-total')).toHaveText('1 contact');
  await expect(theirs.getByRole('button', { name: /Delete|Save|Duplicate/ })).toHaveCount(0);

  await theirs.goto(s.address('&panel=suppressions'));
  await expect(theirs.getByTestId('suppression-row')).toContainText('bob@example.com');
  await expect(theirs.getByRole('button', { name: /^Lift|Suppress/ })).toHaveCount(0);
  await guest.close();
});

test('asks before what was typed is lost, whichever way one leaves, and not after a save', async ({ page, request }) => {
  const s = await seed(request, 'Leaving');
  const { contact } = await s.api<{ contact: { id: string } }>('/contacts', { address: 'ada@example.com' });
  await signIn(page);
  const dialog = page.getByRole('dialog');
  const name = page.getByLabel('Name', { exact: true });
  const ways: [string, () => Promise<unknown>, RegExp][] = [
    ['another tab', () => page.getByRole('tab', { name: 'Lists' }).click(), /panel=lists$/],
    ['its own tab', () => page.getByRole('tab', { name: 'Segments' }).click(), /panel=segments$/],
    ['another group', () => page.getByRole('tab', { name: 'Settings' }).click(), /tab=settings$/],
    ['the way back', () => page.getByRole('button', { name: 'Segments', exact: true }).click(), /panel=segments$/],
    ['the back button', () => page.goBack(), /panel=segments$/],
    ['the sidebar', () => page.getByRole('link', { name: 'Projects' }).first().click(), /\/$/],
  ];
  for (const [way, leave, there] of ways) {
    await page.goto(s.address('&panel=segments'));
    await page.getByRole('link', { name: 'New segment' }).first().click();
    await name.fill('Ten minutes of work');
    await leave();
    await expect(dialog, way).toContainText('Leave without saving?');
    await dialog.getByRole('button', { name: 'Keep editing' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(name).toHaveValue('Ten minutes of work');
    await leave();
    await dialog.getByRole('button', { name: 'Leave without saving' }).click();
    await expect(page, way).toHaveURL(there);
  }

  await expect(page.getByRole('heading', { name: 'Projects' })).toBeVisible();

  // A reload is asked by the browser itself.
  const asked: string[] = [];
  page.on('dialog', (native) => (asked.push(native.type()), native.accept()));
  await page.goto(s.address('&panel=segments&open=new-segment'));
  await name.fill('Reloaded');
  await page.reload();
  await expect(name).toHaveValue('');
  expect(asked).toEqual(['beforeunload']);

  // Created, copied and deleted: nothing is lost, so nothing is asked, even by a second press.
  await name.fill('Mine');
  await page.getByLabel('Field').selectOption('company');
  await page.getByLabel('Value').fill('Inlet');
  await page.getByRole('button', { name: 'Create the segment' }).dblclick();
  await expect(page.getByRole('heading', { name: 'Mine' })).toBeVisible();
  await page.getByRole('button', { name: 'Duplicate' }).dblclick();
  await expect(page.getByRole('heading', { name: 'Mine (copy)' })).toBeVisible();
  expect((await s.api<{ segments: unknown[] }>('/segments')).segments).toHaveLength(2);
  await page.getByLabel('Value').fill('Changed and then deleted');
  await expect(page.getByRole('button', { name: 'Duplicate' })).toBeDisabled();
  await page.getByRole('button', { name: 'Delete' }).click();
  await dialog.getByRole('button', { name: 'Delete the segment' }).click();
  await expect(page.getByTestId('segment-row')).toHaveCount(1);
  await expect(dialog).toHaveCount(0);

  // A list and a contact are edited too, and a mapping is work.
  await page.goto(s.address(`&panel=lists&open=${s.listId}`));
  await expect(page.getByRole('button', { name: 'Save the list' })).toBeDisabled();
  await page.getByLabel('Description').fill('Once a month');
  await page.getByRole('tab', { name: 'Contacts' }).click();
  await expect(dialog).toContainText('What you changed in Product updates is lost.');
  await dialog.getByRole('button', { name: 'Leave without saving' }).click();
  await page.getByRole('link', { name: 'ada@example.com' }).click();
  await page.getByRole('button', { name: 'Edit' }).click();
  await page.getByLabel('Company').fill('Analytical Engines');
  await page.getByRole('button', { name: 'Contacts', exact: true }).click();
  await expect(dialog).toContainText('What you changed about ada@example.com is lost.');
  await dialog.getByRole('button', { name: 'Keep editing' }).click();
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByText('Contact saved.')).toBeVisible();
  expect((await s.api<{ company: string }>(`/contacts/${contact.id}`)).company).toBe('Analytical Engines');
  const { id } = await s.api<{ id: string }>('/imports', { csv: 'email,State\nx@example.com,actif', filename: 'people.csv' });
  await page.goto(s.address(`&open=${id}`));
  await page.getByLabel('What State becomes').selectOption('status');
  await page.getByRole('link', { name: 'All imports' }).click();
  await expect(dialog).toContainText('nothing is imported until you start it');
});

test('keeps what a colleague or the backend changed while somebody was editing', async ({ page, request }) => {
  const s = await seed(request, 'Two at once');
  const patch = async (path: string, data: unknown) => expect((await request.patch(`/v1/email-databases/${s.databaseId}${path}`, { data })).ok()).toBe(true);
  const { contact } = await s.api<{ contact: { id: string } }>('/contacts', { address: 'ada@example.com', attributes: { plan: 'free' }, tags: { add: ['beta', 'old'] } });
  await signIn(page);
  await page.goto(s.address(`&open=${contact.id}`));
  await page.getByRole('button', { name: 'Edit' }).click();
  await page.getByLabel('Company').fill('Analytical Engines');
  await page.getByRole('button', { name: 'Remove old' }).click();
  await patch(`/contacts/${contact.id}`, { firstName: 'Ada', attributes: { seats: 3 }, tags: { add: ['vip'] } });
  // Another card of the page reads the contact again under the form.
  await page.getByRole('button', { name: 'Stop writing to them' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Stop writing to them' }).click();
  await expect(page.getByText('Address suppressed.')).toBeVisible();
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByText('Contact saved.')).toBeVisible();
  expect(await s.api(`/contacts/${contact.id}`)).toMatchObject({ firstName: 'Ada', company: 'Analytical Engines', attributes: { plan: 'free', seats: 3 }, tags: ['beta', 'vip'] });

  await page.goto(s.address(`&panel=lists&open=${s.listId}`));
  await page.getByLabel('Description').fill('Once a month');
  await patch(`/lists/${s.listId}`, { name: 'Harbour news', doubleOptIn: false });
  await page.getByRole('button', { name: 'Save the list' }).click();
  await expect(page.getByRole('heading', { name: 'Harbour news' })).toBeVisible();
  await expect(page.getByLabel('Name, in English')).toHaveValue('Harbour news');
  expect(await s.api(`/lists/${s.listId}`)).toMatchObject({ name: 'Harbour news', description: 'Once a month', doubleOptIn: false });

  // The rules of a segment are one thing: nobody's replace another's without a word.
  const rules = (value: string) => ({ groups: [{ rules: [{ field: 'company', operator: 'equals', value }] }] });
  const stored = async () => (await s.api<{ name: string; definition: { groups: { rules: { value: string }[] }[] } }>(`/segments/${id}`));
  const { id } = await s.api<{ id: string }>('/segments', { name: 'Customers', definition: rules('One') });
  await page.goto(s.address(`&panel=segments&open=${id}`));
  await page.getByLabel('Value').fill('Mine');
  await patch(`/segments/${id}`, { name: 'Clients', definition: rules('Theirs') });
  await page.getByRole('button', { name: 'Save the segment' }).click();
  await expect(page.getByTestId('segment-editor').getByRole('alert')).toContainText('Somebody changed the rules of this segment since you opened it.');
  expect((await stored()).definition.groups[0]!.rules[0]!.value).toBe('Theirs');
  await page.getByRole('button', { name: 'Read theirs' }).click();
  await expect(page.getByLabel('Value')).toHaveValue('Theirs');
  await page.getByLabel('Value').fill('Mine after all');
  await patch(`/segments/${id}`, { definition: rules('Theirs again') });
  await page.getByRole('button', { name: 'Save the segment' }).click();
  await page.getByRole('button', { name: 'Replace their rules' }).click();
  await expect(page.getByText('Segment saved.')).toBeVisible();
  expect(await stored()).toMatchObject({ name: 'Clients', definition: { groups: [{ rules: [{ value: 'Mine after all' }] }] } });
});

test('a change to many stops with its page, and one press is one act', async ({ page, request }) => {
  const s = await seed(request, 'Left behind');
  for (const half of [0, 1]) await s.api('/contacts/batch', { contacts: Array.from({ length: 1000 }, (_, i) => ({ address: `p${half}-${i}@example.com` })) });
  await signIn(page);
  await page.goto(s.address('&panel=lists'));
  await page.getByRole('tab', { name: 'Contacts' }).click();
  await page.getByTestId('contact-row').first().getByRole('checkbox').click();
  await page.getByRole('button', { name: 'Select all 2,000 contacts' }).click();
  await page.getByRole('button', { name: 'Change them' }).click();
  await page.getByRole('menuitem', { name: 'Delete' }).click();
  let batches = 0;
  await page.route('**/contacts/bulk', async (route) => {
    batches += 1;
    await new Promise((resolve) => setTimeout(resolve, 600));
    await route.continue();
  });
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: 'Delete 2,000 contacts' }).dblclick();
  await expect(dialog.getByRole('status')).toContainText('Deleting: 500 of 2,000.');
  await expect(dialog.getByRole('alert')).toHaveCount(0);
  await page.goBack();
  await expect(page.getByRole('dialog', { name: 'Stop here?' })).toContainText('the rest is untouched');
  await page.getByRole('button', { name: 'Stop and leave' }).click();
  await expect(page).toHaveURL(/panel=lists$/);
  await page.waitForTimeout(1_500);
  const left = batches;
  await page.waitForTimeout(1_500);
  expect(batches).toBe(left);
  expect(batches).toBeLessThan(4);
  expect((await s.api<{ total: number }>('/contacts/search', { limit: 1 })).total).toBe(2000 - batches * 500);

  // Done, but the answer is lost: it does not say that nothing was changed.
  await page.unroute('**/contacts/bulk');
  await page.getByRole('tab', { name: 'Contacts' }).click();
  await expect(page.getByText(/^1 to 50 of/)).toBeVisible();
  await expect(page.getByRole('region', { name: 'Selection' })).toHaveCount(0);
  await page.getByTestId('contact-row').first().getByRole('checkbox').click();
  await page.getByRole('button', { name: 'Change them' }).click();
  await page.getByRole('menuitem', { name: 'Delete' }).click();
  await expect(dialog.getByRole('button', { name: 'Delete 1 contact' })).toBeEnabled();
  let lost = false;
  await page.route('**/contacts/bulk', async (route) => {
    if (lost) return route.continue();
    lost = true;
    await route.fetch();
    await route.abort();
  });
  await dialog.getByRole('button', { name: 'Delete 1 contact' }).click();
  await expect(dialog.getByRole('alert')).toContainText('some of them may be done already');
  await expect(dialog.getByRole('button', { name: 'Delete 0 contacts' })).toBeDisabled();
  await dialog.getByRole('button', { name: 'Cancel' }).click();

  await page.getByRole('tab', { name: 'Lists' }).click();
  await page.getByRole('link', { name: 'New list' }).click();
  await page.getByLabel('Name, in English').fill('Once');
  await page.getByRole('button', { name: 'Create the list' }).dblclick();
  await expect(page.getByRole('heading', { name: 'Once' })).toBeVisible();
  expect((await s.api<{ lists: unknown[] }>('/lists')).lists).toHaveLength(2);
});

test('the keyboard writes a segment alone and never loses its place', async ({ page, request }) => {
  const s = await seed(request, 'Keyboard');
  await s.api('/contacts', { address: 'ada@example.com', company: 'Inlet' });
  const { contact } = await s.api<{ contact: { id: string } }>('/contacts', { address: 'bob@example.com', subscriptions: [agreed] });
  await signIn(page);
  await page.goto(s.address('&panel=segments'));
  const { keyboard } = page;
  await page.getByRole('link', { name: 'New segment' }).focus();
  await keyboard.press('Enter');
  await expect(page.getByRole('heading', { name: 'New segment' })).toBeFocused();
  await keyboard.press('Tab');
  await keyboard.type('Inlet people');
  for (const key of ['Tab', 'Tab', 'Tab']) await keyboard.press(key);
  await expect(page.getByLabel('Field')).toBeFocused();
  await keyboard.type('Comp');
  await expect(page.getByLabel('Field')).toHaveValue('company');
  await keyboard.press('Tab');
  await keyboard.press('Tab');
  await keyboard.type('inlet');
  await expect(page.getByTestId('segment-total')).toHaveText('1 contact');
  // A rule added takes the focus; removed, it gives it back.
  await page.getByRole('button', { name: 'Add a rule' }).focus();
  await keyboard.press('Enter');
  await expect(page.getByRole('group', { name: 'rule 2' }).getByLabel('Field')).toBeFocused();
  await page.getByRole('button', { name: 'Remove rule 2' }).focus();
  await keyboard.press('Enter');
  await expect(page.getByRole('button', { name: 'Add a rule' })).toBeFocused();
  await page.getByLabel('Value').focus();
  await keyboard.press('Enter');
  await expect(page.getByRole('heading', { name: 'Inlet people' })).toBeVisible();

  // Back from a contact, on the line one left by; one press of the back button for one tab.
  await page.getByRole('tab', { name: 'Lists' }).click();
  await page.getByRole('tab', { name: 'Contacts' }).click();
  const bob = page.getByRole('link', { name: 'bob@example.com' });
  await bob.click();
  await expect(page.getByRole('heading', { name: 'bob@example.com' })).toBeFocused();
  await page.getByRole('tab', { name: 'Contacts' }).click();
  await expect(bob).toBeVisible();
  await bob.focus();
  await keyboard.press('Enter');
  await page.getByRole('button', { name: 'Contacts', exact: true }).focus();
  await keyboard.press('Enter');
  await expect(bob).toBeFocused();
  await page.getByRole('tab', { name: 'Suppressions' }).click();
  await expect(page.getByText('Nobody is suppressed')).toBeVisible();
  await page.goBack();
  await expect(bob).toBeVisible();

  // A dialog gives the focus back to what opened it, a menu's button included.
  await page.getByRole('button', { name: 'Add a contact' }).focus();
  await keyboard.press('Enter');
  await expect(page.getByRole('dialog').getByLabel('Address')).toBeFocused();
  await keyboard.press('Escape');
  await expect(page.getByRole('button', { name: 'Add a contact' })).toBeFocused();
  await page.goto(s.address(`&open=${contact.id}`));
  await page.getByRole('button', { name: 'Change Product updates' }).focus();
  await keyboard.press('Enter');
  await expect(page.getByRole('menuitem', { name: 'Record that they left' })).toContainText('Only they can come back.');
  await keyboard.press('Enter');
  await expect(page.getByRole('dialog')).toContainText('Take them off Product updates?');
  await keyboard.press('Escape');
  await expect(page.getByRole('button', { name: 'Change Product updates' })).toBeFocused();
  await page.getByRole('button', { name: 'Edit' }).focus();
  await keyboard.press('Enter');
  await expect(page.getByLabel('First name')).toBeFocused();
  await page.getByRole('button', { name: 'Cancel' }).focus();
  await keyboard.press('Enter');
  await expect(page.getByRole('button', { name: 'Edit' })).toBeFocused();
});

test('filters by language, suppression and source, and orders by last message', async ({ page, request }) => {
  const s = await seed(request, 'Filters');
  await s.api('/contacts', { address: 'fr@example.com', language: 'fr' });
  await s.api('/contacts', { address: 'ca@example.com', language: 'fr-CA' });
  await s.api('/contacts', { address: 'en@example.com', language: 'en' });
  await s.api('/suppressions', { address: 'en@example.com' });
  const { id } = await s.api<{ id: string }>('/imports', { csv: 'email\nfile@example.com', filename: 'one.csv' });
  await s.api(`/imports/${id}/start`, { columns: [{ column: 0, to: 'address' }], header: true });
  await expect.poll(async () => (await s.api<{ state: string }>(`/imports/${id}`)).state).toBe('finished');
  await signIn(page);
  await page.goto(s.address(''));
  const rows = page.getByTestId('contact-row');
  const filters = page.getByRole('group', { name: 'Filters' });
  await expect(rows).toHaveCount(4);
  await filters.getByLabel('Language').fill('fr');
  await page.keyboard.press('Enter');
  await expect(rows).toHaveCount(2);
  await page.getByRole('button', { name: 'Clear the filters' }).click();
  await expect(rows).toHaveCount(4);
  for (const [value, count] of [['any', 1], ['manual', 1], ['hard_bounce', 0], ['none', 3]] as const) {
    await filters.getByLabel('Suppression').selectOption(value);
    await expect(rows, value).toHaveCount(count);
  }
  await filters.getByLabel('Added by').selectOption('import');
  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText('file@example.com');
  // A filter the address of the page got wrong is refused, and never means everybody.
  for (const wrong of ['&list=lst_gone', '&segment=seg_gone', '&suppression=nonsense', '&source=nonsense', '&language=zzzz', '&tag=%20']) {
    await page.goto(s.address(wrong));
    await expect(page.getByRole('alert'), wrong).toBeVisible();
    await expect(rows, wrong).toHaveCount(0);
  }
  await page.goto(s.address('&sort=lastMessage'));
  await expect(page.getByRole('columnheader', { name: 'Last message' })).toBeVisible();
  await expect(rows.first()).toContainText('Never written to');
});

test('imports a word that comes later in the file, and refuses a file that is too large before it leaves', async ({ page, request }) => {
  const s = await seed(request, 'Later word');
  await signIn(page);
  await page.goto(s.address('&open=import'));
  // Said by the page: a browser whose upload is refused half-way never shows why.
  await page.getByLabel('CSV file').evaluate((input: HTMLInputElement) => {
    const data = new DataTransfer();
    data.items.add(new File([new Uint8Array(50 * 1024 * 1024 + 1)], 'huge.csv', { type: 'text/csv' }));
    input.files = data.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await expect(page.getByRole('alert')).toContainText('an import holds at most 50 MB');
  await expect(page.getByRole('button', { name: 'Read the file' })).toBeDisabled();

  // The server shows the words of the first thousand lines.
  const csv = ['email,State', ...Array.from({ length: 1_100 }, (_, i) => `p${i}@example.com,active`), 'gone@example.com,parti'].join('\n');
  await page.getByLabel('CSV file').setInputFiles({ name: 'people.csv', mimeType: 'text/csv', buffer: Buffer.from(csv) });
  await page.getByRole('button', { name: 'Read the file' }).click();
  await page.getByLabel('What State becomes').selectOption('status');
  await expect(page.getByTestId('status-word')).toHaveCount(1);
  await page.getByLabel('A word that comes later in the file (optional)').fill('Parti');
  await page.keyboard.press('Enter');
  await expect(page.getByText('Say what each status means.')).toBeVisible();
  await page.getByLabel('Meaning of Parti').selectOption('unsubscribed');
  await page.getByRole('button', { name: 'Import 1,101 lines' }).click();
  await expect(page.getByText('Done', { exact: true })).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId('import-refused')).toContainText('0');
  const { suppressions } = await s.api<{ suppressions: { address: string; reason: string }[] }>('/suppressions/search', {});
  expect(suppressions).toMatchObject([{ address: 'gone@example.com', reason: 'unsubscribed_all' }]);
});

test('a Creator does everything but delete people and lift, and an Admin of the database alone is not sent to a closed door', async ({ request, browser }) => {
  const s = await seed(request, 'Roles');
  const { contact } = await s.api<{ contact: { id: string } }>('/contacts', { address: 'ada@example.com', subscriptions: [agreed] });
  await s.api('/suppressions', { address: 'ada@example.com' });
  const as = async (role: string) => {
    const { token } = await s.api<{ token: string }>('/invitations', { role });
    const context = await browser.newContext({ baseURL: E2E.baseUrl, viewport: { width: 1440, height: 900 } });
    expect((await context.request.post(`/v1/invitations/${token}/redeem`, { data: { email: `${role}-${Date.now()}@example.com`, password: 'a-long-enough-password' } })).status()).toBe(200);
    return context.newPage();
  };
  const creator = await as('creator');
  await creator.goto(s.address(''));
  await row(creator, 'ada@example.com').getByRole('checkbox').click();
  await creator.getByRole('button', { name: 'Change them' }).click();
  await expect(creator.getByRole('menuitem')).toHaveCount(5);
  await expect(creator.getByRole('menuitem', { name: 'Delete' })).toHaveCount(0);
  await creator.getByRole('menuitem', { name: 'Add tags' }).click();
  await creator.getByRole('dialog').getByLabel('Tags').fill('vip');
  await creator.getByRole('dialog').getByRole('button', { name: 'Add to 1 contact' }).click();
  await expect(creator.getByRole('dialog').getByRole('status')).toContainText('1 tagged.');
  await creator.goto(s.address(`&open=${contact.id}`));
  await expect(creator.getByRole('button', { name: 'Edit' })).toBeVisible();
  await expect(creator.getByRole('button', { name: /^(Delete|Lift)/ })).toHaveCount(0);
  await creator.goto(s.address('&panel=lists&open=new-list'));
  await creator.getByLabel('Name, in English').fill('By a Creator');
  await creator.getByRole('button', { name: 'Create the list' }).click();
  await expect(creator.getByRole('heading', { name: 'By a Creator' })).toBeVisible();

  const admin = await as('admin');
  await admin.goto(s.address(`&open=${contact.id}`));
  await admin.getByRole('button', { name: 'Delete' }).click();
  // The erasure opens over it (EM-145): the settings of the project, which has it too, are not theirs to open.
  await expect(admin.getByRole('dialog').getByRole('link')).toHaveCount(0);
  await admin.getByRole('dialog').getByRole('button', { name: 'erase them instead' }).click();
  await expect(admin.getByRole('dialog').getByTestId('erase-preview')).toContainText('1 contact');
  await admin.getByRole('dialog').getByRole('button', { name: 'Close' }).click();
  await admin.getByRole('button', { name: 'Delete' }).click();

  const viewer = await as('viewer');
  await viewer.goto(s.address('&panel=lists&open=new-list'));
  await expect(viewer.getByText('A Creator or Admin creates lists')).toBeVisible();
  for (const one of [creator, admin, viewer]) await one.context().close();
});

test('every screen, in both themes, wide and on a phone', async ({ page, request }) => {
  test.setTimeout(180_000);
  const s = await seed(request, 'Screens');
  const names = ['Ada Lovelace', 'Grace Hopper', 'Alan Turing', 'Katherine Johnson', 'Margaret Hamilton', 'Radia Perlman', 'Tim Berners-Lee', 'Barbara Liskov'];
  await s.api('/contacts/batch', {
    contacts: names.map((name, i) => {
      const [firstName, lastName] = name.split(' ') as [string, string];
      return { address: `${firstName}.${lastName}@a-rather-long-company-name-${i}.example`.toLowerCase(), firstName, lastName, company: i % 3 ? 'Analytical Engines' : null, userId: `user_${1800 + i}`, language: ['en', 'fr', 'pt-BR'][i % 3], attributes: { plan: i % 2 ? 'pro' : 'free', seats: i * 3 }, tags: { add: ['beta', 'onboarded', 'conference-2026', 'veteran'].slice(0, (i % 4) + 1) }, subscriptions: [{ ...agreed }] };
    }),
  });
  const { contacts } = await s.api<{ contacts: { id: string; address: string }[] }>('/contacts/search', {});
  const ada = contacts.find((one) => one.address.startsWith('ada'))!;
  await s.api('/messages', { to: ada.address, content: { en: { subject: 'Your receipt', markdown: 'Thank you.' } } }).catch(() => undefined);
  await s.api('/suppressions', { address: ada.address, note: 'Asked by phone, will write again when the project resumes' });
  await s.api('/suppressions', { address: 'left@example.com', reason: 'unsubscribed_all' });
  const segment = await s.api<{ id: string }>('/segments', { name: 'Pro who did not click', description: 'For the win-back message', definition: { groups: [{ rules: [{ field: 'attribute', key: 'plan', operator: 'equals', value: 'pro' }, { field: 'engagement', operator: 'not_clicked', days: 90 }] }, { match: 'any', rules: [{ field: 'list', list: 'product-updates', operator: 'one_of', value: ['subscribed', 'pending'] }, { field: 'createdAt', operator: 'after', value: '2026-01-01' }] }] } });
  const upload = async (csv: string) => (await s.api<{ id: string }>('/imports', { csv, filename: 'former-tool.csv' })).id;
  const waiting = await upload('email,name,State,Left on,Seats\nx@example.com,X,actif,,3\ny@example.com,Y,parti,2025-01-02,4');
  const finished = await upload('email,status\nz@example.com,active\nnot an address,active');
  await s.api(`/imports/${finished}/start`, {});
  await expect.poll(async () => (await s.api<{ state: string }>(`/imports/${finished}`)).state).toBe('finished');

  await signIn(page);
  const screens: [string, string][] = [
    ['contacts', ''],
    ['contact', `&open=${ada.id}`],
    ['lists', '&panel=lists'],
    ['list', `&panel=lists&open=${s.listId}`],
    ['segments', '&panel=segments'],
    ['segment', `&panel=segments&open=${segment.id}`],
    ['suppressions', '&panel=suppressions'],
    ['import', '&open=import'],
    ['import-mapping', `&open=${waiting}`],
    ['import-done', `&open=${finished}`],
    ['imports', '&open=imports'],
  ];
  for (const { theme, width } of [{ theme: 'light', width: 1440 }, { theme: 'dark', width: 1440 }, { theme: 'light', width: 390 }, { theme: 'dark', width: 390 }, { theme: 'light', width: 1920 }]) {
    await page.setViewportSize({ width, height: 900 });
    await page.evaluate((value) => localStorage.setItem('inlet-theme', value), theme);
    for (const [name, search] of screens) {
      await page.goto(s.address(search));
      await page.waitForLoadState('networkidle');
      expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), `${name} at ${width}`).toBeLessThanOrEqual(0);
      // Every control has a name.
      const unnamed = await page.evaluate(() =>
        [...document.querySelectorAll('main input, main select, main textarea, main button')]
          .filter((one) => !(one as HTMLInputElement).labels?.length && !one.getAttribute('aria-label') && !one.getAttribute('aria-labelledby') && !one.textContent?.trim() && !one.hasAttribute('aria-hidden'))
          .map((one) => one.outerHTML.slice(0, 200)),
      );
      expect(unnamed, name).toEqual([]);
      await page.screenshot({ path: test.info().outputPath(`${width}-${theme}-${name}.png`), fullPage: true, animations: 'disabled' });
    }
  }
});
