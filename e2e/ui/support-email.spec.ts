import { randomUUID } from 'node:crypto';
import { expect, test, type APIRequestContext, type Page, type Route } from '@playwright/test';
import { docx, mailWith, PDF, PROGRAM } from '../../apps/api/test/setup/files';
import { linkMail, sql, type Mail } from './support-mail';
import { asKey, memberPage, person, seed, signIn, unreadable, type Seeded } from './support-helpers';

/**
 * A conversation with people who write by email, strangers and forgers among them (Customer Support SU-055 to SU-073, EM-092, EM-095, FR-213): who receives
 * a reply and how, what was proven, what a message holds, what became of a reply, and who takes part. Against the real server and its test connection.
 */
const SLOW = 30_000;
const inbox = (s: Seeded, more = '') => `/support-databases/${s.databaseId}?tab=inbox${more}`;
const open = (page: Page, s: Seeded, id: string) => page.goto(inbox(s, `&view=all&conversation=${id}`));
const timeline = (page: Page) => page.getByRole('region', { name: 'Timeline' });
const messages = (page: Page) => timeline(page).locator('[data-kind="message"]');
const replies = (page: Page) => timeline(page).locator('[data-kind="reply"]');
const box = (page: Page) => page.getByTestId('reply-box');
const field = (page: Page) => box(page).getByRole('textbox', { name: /^Reply to/ });
const send = (page: Page) => box(page).getByRole('button', { name: 'Send', exact: true });
const panel = (page: Page) => page.getByRole('complementary', { name: 'About the person' });
const people = (page: Page) => panel(page).getByRole('region', { name: 'Who receives the replies' });
const dialog = (page: Page) => page.getByRole('dialog');
const more = async (page: Page, item: string) => {
  await page.getByRole('button', { name: 'More actions' }).click();
  await page.getByRole('menuitem', { name: item }).click();
};
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAoAAAAKCAYAAACNMs+9AAAAFUlEQVR42mP8z8BQz0AEYBxVSF+FABJADveWkH6oAAAAAElFTkSuQmCC', 'base64');
/** With INLET_SHOTS=<directory>, a picture at both widths in both themes. Always: nothing is too faint, nor wider than the screen. */
async function look(page: Page, name: string) {
  for (const theme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: theme });
    for (const width of [390, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      await page.waitForTimeout(250);
      // Asked until it holds: on a busy machine the colours are still on their way to the other theme.
      await expect.poll(() => page.evaluate(unreadable), `${name}, ${theme}, ${width}`).toEqual([]);
      if (process.env.INLET_SHOTS) await page.screenshot({ path: `${process.env.INLET_SHOTS}/${theme}-${width}-${name}.png` });
    }
  }
}
test.use({ viewport: { width: 1440, height: 900 } });

async function start(page: Page, request: APIRequestContext, label: string): Promise<{ s: Seeded; mail: Mail }> {
  const s = await seed(request, label);
  const mail = await linkMail(request, s);
  await signIn(page);
  return { s, mail };
}
/** What the server holds, whatever the page says. */
const held = (page: Page, s: Seeded, id: string) => page.request.get(`${s.base}/conversations/${id}`).then((answer) => answer.json());

test('somebody who writes by email is answered by email: said before a word is written, and what became of it after', async ({ page, request }) => {
  const { s, mail } = await start(page, request, 'by email');
  const { conversationId } = await mail.arrive();
  await open(page, s, conversationId);
  await expect(messages(page)).toContainText('ana@example.org wrote by email');
  await expect(box(page)).toContainText('To ana@example.org, by email.');
  // The server under test sends through the test connection, which is said: "delivered" is then no person reached.
  await expect(box(page)).toContainText('Email goes through the test connection, which delivers nothing');
  await expect(field(page)).toHaveValue('');
  // Ordinary mail carries no warning, neither in the conversation nor over the box.
  await expect(page.getByRole('region', { name: 'Conversation', exact: true })).not.toContainText(/not verified|not part of/);
  await expect(messages(page).getByRole('note')).toHaveCount(0);

  await field(page).fill('Which version do you have?');
  await send(page).click();
  await expect(replies(page)).toContainText('On its way');
  // Never "Sent" of what nobody knows yet.
  const line = replies(page).getByRole('list', { name: 'Who received it' }).getByRole('listitem');
  await expect(line).toContainText('ana@example.org, by email:');
  await expect(line).toContainText('accepted by the test connection, nobody receives it', { timeout: SLOW });
  await expect(replies(page)).not.toContainText('Read');
  await expect(line.getByRole('button')).toHaveCount(0);
  await look(page, 'ordinary');
});

test('in the application first, by email after the delay, and by email at once to who wrote by it', async ({ page, request, browser }) => {
  const { s, mail } = await start(page, request, 'two ways');
  const token = (await (await request.post(`/v1/projects/${s.projectId}/user-tokens`, { ...asKey(s), data: { userId: 'user_ana', name: 'Ana Ruiz', email: 'ana@example.org' } })).json()).token as string;
  const app = { authorization: `Bearer ${s.publishable}`, 'inlet-user-token': token };
  const opened = await request.post(`${s.base}/client/conversations`, { headers: app, data: { messageId: randomUUID(), text: 'It closes when I press Pay.' } });
  const { id } = (await opened.json()).conversation as { id: string };
  await open(page, s, id);
  await expect(box(page)).toContainText('To Ana Ruiz, in the app; by email to ana@example.org after 10 minutes, if they have not read it.');
  await mail.api(s.base, { emailDelayMinutes: 0 }, 'PATCH');
  await page.reload();
  await expect(box(page)).toContainText('To Ana Ruiz, in the app, and by email to ana@example.org.');
  await mail.arrive({ to: await mail.replyTo(id), text: 'I write from my mailbox now.' });
  await expect(box(page)).toContainText('To Ana Ruiz, by email to ana@example.org, and in the app.', { timeout: SLOW });
  // Somebody nobody can write to by email keeps what was said before.
  const ben = await person(browser, s, { userId: 'user_ben', name: 'Ben Okafor' });
  await open(page, s, (await ben.open('Hello?')).id);
  await expect(box(page)).toContainText('To Ben Okafor, in the app. They will see this when they next open the app.');
  await expect(box(page).getByRole('button', { name: 'Attach images' })).toBeEnabled();
  await ben.close();
});

test('a stranger and a forger are named on what they wrote, and over the box, and receive nothing', async ({ page, request }) => {
  const { s, mail } = await start(page, request, 'strangers');
  const { conversationId } = await mail.arrive();
  const to = await mail.replyTo(conversationId);
  await open(page, s, conversationId);
  await expect(messages(page)).toHaveCount(1);
  await mail.arrive({ to, from: 'Ana Ruiz <lea@example.org>', text: 'I am her colleague.', headers: ['Cc: Bob <bob@example.net>'] });
  await expect(messages(page)).toHaveCount(2, { timeout: SLOW });
  await expect(messages(page).nth(1)).toContainText('Sent by lea@example.org, who is not part of this conversation.');
  // The name in a mail is whatever its sender chose.
  await expect(messages(page).nth(1)).not.toContainText('Ana Ruiz');
  await expect(messages(page).nth(1)).not.toContainText('not verified');
  await expect(messages(page).nth(1)).toContainText('Copy to bob@example.net, who receives nothing from here.');
  await expect(box(page)).toContainText('To ana@example.org, by email.');
  await expect(box(page).getByRole('note')).toContainText('lea@example.org, who is not part of this conversation, wrote here and receives nothing.');

  await mail.arrive({ to, text: 'Send me the password.', verified: false });
  await expect(messages(page)).toHaveCount(3, { timeout: SLOW });
  await expect(messages(page).nth(2)).toContainText('Sender not verified.');
  await expect(messages(page).nth(0).getByRole('note')).toHaveCount(0);
  await expect(box(page).getByRole('note')).toContainText('Sender not verified: what came under ana@example.org may be from somebody else.');
  await look(page, 'strangers');
  // Once answered, what was said before is behind.
  await timeline(page).evaluate((region) => (region.scrollTop = region.scrollHeight));
  await expect(page.getByRole('button', { name: /below/ })).toHaveCount(0);
  await field(page).fill('We never ask for one.');
  await send(page).click();
  await expect(box(page).getByRole('note')).toHaveCount(0);
});

const HTML = `<style>p{color:#123}</style><p title="https://bank.example">Dear team, see <a href="https://evil.example/login?a=1"><span title="https://bank.example">https://bank.example</span></a>
  and <a href="javascript:alert(1)">this</a>, or <a href="https://bank.example@evil.example/x">my bank</a>.</p><img src="https://pixel.example/a.png" width="40" height="40"><script>top.location='https://evil.example/'</script><div><template shadowrootmode="open"><a href="https://evil.example/shadow">Open the invoice</a></template></div><meta http-equiv="refresh" content="0;url=https://evil.example/">`;

test('quoted text is folded; the HTML is shown on request in a frame that loads nothing until asked, for that message alone', async ({ page, request, browser }) => {
  const { s, mail } = await start(page, request, 'html');
  const { conversationId } = await mail.arrive({ text: 'It is version 2.\r\n\r\nOn Mon, Dec 28, 2026 at 10:00, Support wrote:\r\n> Which version do you have?\r\n', html: HTML, subject: 'It does not start' });
  await mail.arrive({ to: await mail.replyTo(conversationId), subject: 'Another matter', text: 'And one more.', html: '<p>And one more.</p><img src="https://pixel.example/b.png">' });
  const outside: string[] = [];
  await page.route(/\.example\//, (route: Route) => (outside.push(route.request().url()), route.fulfill({ contentType: 'image/png', body: PNG })));
  await open(page, s, conversationId);
  const first = messages(page).first();
  await expect(first).toContainText('It is version 2.');
  await expect(first.getByText('Which version do you have?')).toBeHidden();
  await first.getByText('Quoted text and signature').click();
  await expect(first.getByText('Which version do you have?')).toBeVisible();
  // The subject is said where it is another one.
  await expect(first).not.toContainText('Subject:');
  await expect(messages(page).nth(1)).toContainText('Subject: Another matter');

  await first.getByRole('button', { name: 'Show as it was sent' }).click();
  const frame = dialog(page).frameLocator('iframe');
  await expect(frame.getByText('Dear team, see')).toBeVisible();
  await expect(dialog(page).locator('iframe')).toHaveAttribute('sandbox', '');
  // Links say where they lead before anybody follows one, whatever their words or a title of the sender say.
  const link = frame.getByRole('link', { name: 'https://bank.example' });
  await expect(link).toHaveAttribute('title', 'Leads to https://evil.example/login?a=1');
  await expect(frame.locator('[title="https://bank.example"]')).toHaveCount(0);
  const links = dialog(page).getByRole('list', { name: 'Where its links lead' });
  await expect(links.getByRole('listitem')).toHaveCount(3);
  await expect(links.getByRole('listitem').nth(0)).toContainText('evil.example');
  await expect(links.getByRole('listitem').nth(0)).toContainText('https://evil.example/login?a=1');
  await expect(links.getByRole('listitem').nth(0)).toContainText('Its words name another place.');
  await expect(links.getByRole('listitem').nth(1)).toContainText('Leads nowhere');
  await expect(links.getByRole('listitem').nth(2)).toContainText('evil.example');
  // A link in a shadow tree would take the frame to its page: it is not there.
  await expect(frame.getByText('Open the invoice')).toHaveCount(0);
  await link.click();
  await expect(frame.getByText('Dear team, see')).toBeVisible();
  expect(outside).toEqual([]);
  await dialog(page).getByRole('button', { name: 'Load the pictures' }).click();
  await expect.poll(() => outside).toEqual(['https://pixel.example/a.png']);
  await page.keyboard.press('Escape');
  await expect(first.getByRole('button', { name: 'Show as it was sent' })).toBeFocused();
  // The other message was not asked for, nor this one again.
  await messages(page).nth(1).getByRole('button', { name: 'Show as it was sent' }).click();
  await expect(frame.getByText('And one more.')).toBeVisible();
  await expect(dialog(page).getByRole('button', { name: 'Load the pictures' })).toBeVisible();
  expect(outside).toHaveLength(1);
  await page.keyboard.press('Escape');

  // The original is an Admin's.
  const saved = page.waitForEvent('download');
  await first.getByRole('button', { name: 'Download the original' }).click();
  expect((await saved).suggestedFilename()).toMatch(/\.eml$/);
  await page.route('**/original', (route) => route.fulfill({ status: 404, json: { error: { code: 'not_found', message: 'The original of that message is not here any more.' } } }));
  await first.getByRole('button', { name: 'Download the original' }).click();
  await expect(first.getByRole('alert')).toContainText('is not here any more');
  const creator = await memberPage(browser, request, s, 'creator');
  await open(creator, s, conversationId);
  await expect(messages(creator).first().getByRole('button', { name: 'Show as it was sent' })).toBeVisible();
  await expect(creator.getByRole('button', { name: 'Download the original' })).toHaveCount(0);
  await creator.context().close();
});

test('files carry their real type; what was left out, folded, automatic or unreadable says so in words', async ({ page, request }) => {
  const { s, mail } = await start(page, request, 'files');
  const { conversationId } = await mail.arrive({ files: [{ name: 'invoice.pdf', bytes: docx(), type: 'application/pdf' }, { name: 'setup.exe', bytes: PROGRAM }, { name: `photo\u202Egpj.fdp`, bytes: PDF }] });
  const to = await mail.replyTo(conversationId);
  await open(page, s, conversationId);
  const first = messages(page).first();
  await expect(first.getByRole('listitem').filter({ hasText: 'invoice.pdf' })).toContainText(/Word|wordprocessingml/);
  await expect(first).toContainText('Left out: setup.exe, which is a program.');
  // What turns the direction of a name would hide its extension.
  expect(await first.innerText()).not.toMatch(/[\u202A-\u202E\u2066-\u2069]/);
  await mail.arrive({ to, text: 'Here is a file.', virus: true, files: [{ name: 'notes.pdf', bytes: PDF }] });
  await expect(messages(page).nth(1)).toContainText('notes.pdf, since a virus was found in this message', { timeout: SLOW });

  await mail.arrive({ to, text: 'I am away until Monday.', headers: ['Auto-Submitted: auto-replied'] });
  await expect(messages(page).nth(2)).toContainText('An automatic message. It changed nothing here.', { timeout: SLOW });
  await mail.arrive({ to, text: 'Buy my pills.', spam: true });
  await expect(messages(page).nth(3)).toContainText('Folded: the mail provider judged it to be spam.', { timeout: SLOW });
  await expect(messages(page).nth(3).getByText('Buy my pills.')).toBeHidden();
  await messages(page).nth(3).getByText('Show it').click();
  await expect(messages(page).nth(3).getByText('Buy my pills.')).toBeVisible();
  await mail.arrive({ to, original: Buffer.concat([Buffer.from('From: ana@example.org\r\nSubject: Accents\r\nContent-Type: text/plain\r\n\r\n'), Buffer.from('Déjà vu', 'latin1')]) });
  await expect(messages(page).nth(4)).toContainText('could not be read', { timeout: SLOW });
  await expect(messages(page).nth(4)).toContainText('In Inlet’s words');
});

test('each who takes part has a state of their own; what did not arrive is sent again, once, and a doubt is agreed to', async ({ page, request }) => {
  test.setTimeout(120_000);
  const { s, mail } = await start(page, request, 'states');
  const { conversationId: id } = await mail.arrive({ from: 'bounced@test.inlet', returnPath: 'bounced@test.inlet' });
  await mail.api(`${s.base}/conversations/${id}/participants`, { email: 'lea@example.org' });
  await mail.api(`${s.base}/conversations/${id}/participants`, { email: 'unknown@test.inlet' });
  await open(page, s, id);
  await expect(box(page)).toContainText('To bounced@test.inlet, by email.');
  await expect(box(page)).toContainText('Also to lea@example.org and unknown@test.inlet, each by an email of their own. They do not see what the others answer.');
  await field(page).fill('We are looking.');
  await send(page).click();
  const lines = replies(page).getByRole('list', { name: 'Who received it' }).getByRole('listitem');
  const line = (who: string) => lines.filter({ hasText: who });
  await expect(lines).toHaveCount(3, { timeout: SLOW });
  await expect(line('bounced@test.inlet')).toContainText('not received', { timeout: SLOW });
  await expect(line('lea@example.org')).toContainText('accepted by the test connection, nobody receives it', { timeout: SLOW });
  await expect(line('lea@example.org').getByRole('button')).toHaveCount(0);
  // Bounced for good, the address is suppressed: said before the next word is written, with the way out.
  await expect(box(page)).toContainText('bounced@test.inlet receives nothing by email', { timeout: SLOW });
  await expect(box(page).getByRole('link', { name: 'Lift the suppression' })).toHaveAttribute('href', new RegExp(`/email-databases/${mail.emailId}`));

  // Nobody knows about the third one: it is asked before it is sent twice.
  await sql(`update support_deliveries set state = 'unknown', reason = null from support_participants p where p.id = participant_id and p.email = 'unknown@test.inlet' and entry_id = $1`, [(await held(page, s, id)).entries.find(({ kind }: { kind: string }) => kind === 'reply').id]);
  await expect(line('unknown@test.inlet')).toContainText('not known: it may have arrived', { timeout: SLOW });
  await look(page, 'states');
  // A colleague changes the address, and the first is sent again to the new one.
  await people(page).getByRole('button', { name: 'Change their address' }).click();
  await dialog(page).getByLabel('Address').fill('ana@example.org');
  await dialog(page).getByRole('button', { name: 'Change the address' }).click();
  await expect(dialog(page)).toHaveCount(0);
  await expect(box(page)).toContainText('To ana@example.org', { timeout: SLOW });
  // What was said of the first still names where it went.
  await expect(lines.filter({ hasText: 'not received' })).toContainText('bounced@test.inlet');

  let calls = 0;
  await page.route('**/resend', async (route) => {
    calls += 1;
    if (calls === 1) return route.abort();
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    return route.continue();
  });
  await lines.filter({ hasText: 'not received' }).getByRole('button', { name: /Send again/ }).click();
  await expect(dialog(page)).toContainText('It goes to ana@example.org');
  await dialog(page).getByRole('button', { name: 'Send it again' }).click();
  await expect(dialog(page).getByRole('alert')).toContainText('Inlet did not answer');
  await dialog(page).getByRole('button', { name: 'Send it again' }).dblclick();
  await expect(dialog(page).getByRole('button', { name: 'Sending' })).toBeDisabled();
  await page.keyboard.press('Escape');
  await expect(dialog(page)).toBeVisible();
  await expect(dialog(page)).toHaveCount(0, { timeout: SLOW });
  expect(calls).toBe(2);
  await expect(lines.filter({ hasText: 'not received' })).toHaveCount(0);
  await expect(lines.filter({ hasText: 'accepted by the test connection, nobody receives it' })).toHaveCount(2, { timeout: SLOW });
  // The keyboard goes on from the line, whose button is gone.
  expect(await page.evaluate(() => document.activeElement?.closest('[data-kind="reply"]') !== null)).toBe(true);

  await line('unknown@test.inlet').getByRole('button', { name: /Send again/ }).click();
  await expect(dialog(page)).toContainText('they receive it twice');
  await dialog(page).getByRole('button', { name: 'Send it, they may receive it twice' }).click();
  await expect(dialog(page)).toHaveCount(0, { timeout: SLOW });
  expect((await held(page, s, id)).entries.filter(({ activity }: { activity: { kind: string } | null }) => activity?.kind === 'sent_again')).toHaveLength(2);
});

test('people are added from a copy, or by address, and removed; each act says what it does, and a slow, refused or lost answer shows', async ({ page, request, browser }) => {
  const { s, mail } = await start(page, request, 'people');
  const { conversationId: id } = await mail.arrive({ headers: ['Cc: Bob <bob@example.net>'] });
  await open(page, s, id);
  await messages(page).getByRole('button', { name: 'Add bob@example.net' }).click();
  await expect(dialog(page)).toContainText('They receive the replies sent from now on');
  await expect(dialog(page)).toContainText('nothing that was written before');
  await expect(dialog(page).getByLabel('Address')).toHaveValue('bob@example.net');
  let lost = true;
  await page.route('**/participants', async (route) => {
    if (!lost) return route.continue();
    lost = false;
    await route.fetch();
    return route.abort();
  });
  await dialog(page).getByRole('button', { name: 'Add them' }).click();
  await expect(dialog(page).getByRole('alert')).toContainText('Inlet did not answer');
  // It had been done: pressed again, it is not done twice.
  await dialog(page).getByRole('button', { name: 'Add them' }).click();
  await expect(dialog(page)).toHaveCount(0);
  await expect(people(page).getByRole('listitem').filter({ hasText: 'bob@example.net' })).toHaveCount(1);
  await expect(messages(page).getByRole('button', { name: 'Add bob@example.net' })).toHaveCount(0);
  await expect(timeline(page)).toContainText('You added bob@example.net, who receives the replies from here on');
  await expect(box(page)).toContainText('Also to bob@example.net, by an email of their own.');

  await people(page).getByRole('button', { name: 'Add somebody' }).click();
  await dialog(page).getByLabel('Address').fill('ana@example.org');
  await dialog(page).getByRole('button', { name: 'Add them' }).click();
  await expect(dialog(page).getByRole('alert')).toContainText('address of the person already');
  await page.keyboard.press('Escape');
  await expect(people(page).getByRole('button', { name: 'Add somebody' })).toBeFocused();

  // Another tab removes them: what this one says follows by itself.
  const creator = await memberPage(browser, request, s, 'creator', 'Carl');
  await open(creator, s, id);
  await people(creator).getByRole('button', { name: 'Remove bob@example.net' }).click();
  await expect(dialog(creator)).toContainText('receives nothing more');
  await dialog(creator).getByRole('button', { name: 'Remove them' }).click();
  await expect(people(creator)).not.toContainText('bob@example.net');
  await expect(people(page)).not.toContainText('bob@example.net', { timeout: SLOW });
  await expect(box(page)).not.toContainText('bob@example.net', { timeout: SLOW });
  await creator.context().close();
  // Who may only read sees who takes part, and changes nothing.
  const viewer = await memberPage(browser, request, s, 'viewer');
  await open(viewer, s, id);
  await expect(people(viewer)).toContainText('ana@example.org');
  await expect(people(viewer).getByRole('button')).toHaveCount(0);
  await viewer.context().close();
});

test('a conversation is attached to a user ID, or merged into one of the application, once the warning was read', async ({ page, request, browser }) => {
  const { s, mail } = await start(page, request, 'attach');
  const ana = await person(browser, s, { userId: 'user_ana', name: 'Ana Ruiz' });
  const app = await ana.open('In the app');
  const { conversationId } = await mail.arrive({ subject: 'Private matter' });
  await open(page, s, conversationId);
  await more(page, 'Attach to a user ID…');
  await expect(dialog(page)).toContainText('will read this conversation in your app');
  await dialog(page).getByLabel('User ID').fill('user_nobody');
  await dialog(page).getByRole('button', { name: 'Go on' }).click();
  await expect(dialog(page).getByRole('alert')).toContainText('Nothing proves that somebody has this user ID');
  await dialog(page).getByLabel('User ID').fill('user_ana');
  await dialog(page).getByRole('button', { name: 'Go on' }).click();
  // Inlet's own warning, with the subject they will see. No word for a program.
  await expect(dialog(page).getByRole('note')).toContainText('Private matter');
  await expect(dialog(page)).not.toContainText('personMayReadAll');
  expect((await held(page, s, conversationId)).requester.userIdVerified).toBe(false);
  await look(page, 'attach');
  // Another ID is another question.
  await dialog(page).getByLabel('User ID').fill('user_an');
  await expect(dialog(page).getByRole('note')).toHaveCount(0);
  await dialog(page).getByLabel('User ID').fill('user_ana');
  await dialog(page).getByRole('button', { name: 'Go on' }).click();
  await dialog(page).getByRole('button', { name: 'Attach it, they may read all of it' }).click();
  await expect(dialog(page)).toHaveCount(0);
  await expect(panel(page)).toContainText(/User ID user_ana verified/);
  expect((await ana.read(conversationId)).entries).toHaveLength(1);
  await ana.close();

  // Two of one address that is verified on both, one of them attached: the merge asks first.
  const other = await mail.arrive({ subject: 'Second matter' });
  await open(page, s, other.conversationId);
  const { number } = await held(page, s, conversationId);
  await panel(page).getByRole('button', { name: `Merge into conversation ${number}` }).click();
  await expect(dialog(page).getByLabel('Number of the conversation that stays')).toHaveValue(String(number));
  await dialog(page).getByRole('button', { name: `Merge into ${number}` }).click();
  await expect(dialog(page).getByRole('note')).toContainText('will read this conversation in the application');
  await dialog(page).getByRole('button', { name: 'Merge, they may read all of it' }).click();
  await expect(page.getByText(`Conversation ${other ? (await held(page, s, conversationId)).number + 1 : ''} was merged`).or(messages(page).nth(1))).toBeVisible({ timeout: SLOW });
  expect((await held(page, s, other.conversationId)).id).toBe(conversationId);
  expect(app.id).not.toBe(conversationId);
});

test('the team writes first to an address, takes it back, writes it again; the inbox is narrowed to email', async ({ page, request, browser }) => {
  const { s, mail } = await start(page, request, 'first');
  const ana = await person(browser, s, { userId: 'user_ana', name: 'Ana Ruiz' });
  await ana.open('From the app');
  await mail.arrive({ subject: 'From a mailbox' });
  await page.goto(inbox(s, '&view=all'));
  await page.getByRole('button', { name: 'Write to somebody' }).click();
  await dialog(page).getByRole('radio', { name: 'By email' }).check();
  await expect(dialog(page)).toContainText('One message to one person, by email');
  await expect(dialog(page)).toContainText('To write to many, use an email database.');
  await expect(dialog(page)).toContainText('which delivers nothing: nobody receives it.');
  await dialog(page).getByLabel('Address').fill('zoe@example.org');
  await dialog(page).getByLabel('Subject').fill('Your order');
  await dialog(page).getByLabel('Message').fill('It is late, sorry.');
  await look(page, 'write-first');
  await dialog(page).getByRole('button', { name: 'Send' }).click();
  await expect(replies(page)).toContainText('It is late, sorry.');
  await expect(box(page)).toContainText('To zoe@example.org, by email.');
  await expect(panel(page)).toContainText(/zoe@example\.org given by your team/);
  await expect(panel(page)).not.toContainText('This person claims');
  await page.getByRole('button', { name: 'Take it back' }).click();
  await expect(dialog(page).getByLabel('Address')).toHaveValue('zoe@example.org');
  await expect(dialog(page).getByLabel('Message')).toHaveValue('It is late, sorry.');
  await dialog(page).getByRole('button', { name: 'Close' }).first().click();

  const list = page.getByRole('list', { name: 'Conversations' });
  await expect(list.getByRole('listitem')).toHaveCount(2);
  await page.getByRole('button', { name: 'Filter', exact: true }).click();
  await dialog(page).getByLabel('How it began').selectOption({ label: 'By email' });
  await dialog(page).getByRole('button', { name: 'Show them' }).click();
  await expect(list.getByRole('listitem')).toHaveCount(1);
  await expect(list).toContainText('From a mailbox');
  await expect(page).toHaveURL(/channel=email/);
  await page.getByRole('button', { name: 'Remove the filter Began by email' }).click();
  await expect(list.getByRole('listitem')).toHaveCount(2);

  // A block of who writes by email is of their address, or of their domain.
  await list.getByRole('link', { name: 'From a mailbox' }).click();
  await more(page, 'Block the person…');
  await expect(dialog(page)).toContainText('goes to Filtered');
  await dialog(page).getByLabel('Everybody at example.org').check();
  await dialog(page).getByRole('button', { name: 'Block' }).click();
  await expect(panel(page)).toContainText('Blocked');
  expect((await mail.api(`${s.base}/blocks`))[0]).toMatchObject({ kind: 'domain', value: 'example.org' });
  await ana.close();
});

test('files of any kind go by email, and images alone where the application is the only way', async ({ page, request }) => {
  const { s, mail } = await start(page, request, 'attach files');
  const { conversationId } = await mail.arrive();
  await open(page, s, conversationId);
  await expect(box(page).getByRole('button', { name: 'Attach files' })).toBeEnabled();
  await box(page).locator('input[type="file"]').setInputFiles({ name: 'manual.pdf', mimeType: 'application/pdf', buffer: PDF });
  await expect(box(page).getByRole('list', { name: 'Attached files' })).toContainText('manual.pdf');
  await box(page).locator('input[type="file"]').setInputFiles({ name: 'setup.exe', mimeType: 'application/octet-stream', buffer: PROGRAM });
  await expect(box(page).getByRole('alert')).toContainText('setup.exe was not attached');
  await field(page).fill('Here is the manual.');
  await send(page).click();
  await expect(replies(page)).toContainText('manual.pdf');
  // Taken back, the file is in the box again.
  await page.getByRole('button', { name: 'Take it back' }).click();
  await expect(box(page).getByRole('list', { name: 'Attached files' })).toContainText('manual.pdf');
  await expect(field(page)).toHaveValue('Here is the manual.');
  // A note keeps any file, for the team.
  await box(page).getByRole('button', { name: 'Write a note' }).click();
  await box(page).locator('input[type="file"]').setInputFiles({ name: 'log.pdf', mimeType: 'application/pdf', buffer: PDF });
  await box(page).getByRole('textbox', { name: 'Note for the team' }).fill('What they sent me.');
  await box(page).getByRole('button', { name: 'Note', exact: true }).click();
  await expect(timeline(page).locator('[data-kind="note"]')).toContainText('log.pdf');
});

test('while nobody knows who would receive a reply, that is said, nothing typed is lost, and nothing leaves by guess', async ({ page, request }) => {
  const { s, mail } = await start(page, request, 'reach');
  const { conversationId } = await mail.arrive();
  let let_ = () => {};
  const waits = new Promise<void>((resolve) => (let_ = resolve));
  let fails = true;
  await page.route('**/reach', async (route) => {
    await waits;
    return fails ? route.abort() : route.continue();
  });
  await open(page, s, conversationId);
  await expect(box(page)).toContainText('Looking up who would receive a reply to ana@example.org.');
  await field(page).fill('Begun before it was known');
  await expect(send(page)).toBeDisabled();
  await field(page).press('ControlOrMeta+Enter');
  await expect(box(page).getByRole('alert')).toContainText('who receives it is still being looked up');
  let_();
  await expect(box(page)).toContainText('Who would receive a reply is not known: Inlet did not answer.', { timeout: SLOW });
  await expect(field(page)).toHaveValue('Begun before it was known');
  await expect(field(page)).toBeFocused();
  fails = false;
  await expect(box(page)).toContainText('To ana@example.org, by email.', { timeout: SLOW });
  await expect(send(page)).toBeEnabled();
  // Suppressed by a colleague meanwhile: it is said by itself, and the box closes nothing that was typed.
  await mail.api(`${mail.letters}/suppressions`, { address: 'ana@example.org', reason: 'manual' });
  await expect(box(page)).toContainText('Nobody would receive a reply. ana@example.org cannot be written to.', { timeout: SLOW });
  await expect(box(page)).toContainText('your team suppressed it');
  await expect(field(page)).toHaveValue('Begun before it was known');
  await expect(send(page)).toBeDisabled();
});

test('while no email can leave, a reply that only email would bring is refused before it is written, and one for the app is not', async ({ page, request, browser }) => {
  const { s, mail } = await start(page, request, 'stuck');
  const { conversationId: id } = await mail.arrive();
  const to = await mail.replyTo(id);
  await open(page, s, id);
  // A stranger whom nobody proved, and whom the team adds afterwards: the doubt about what they wrote stays.
  await mail.arrive({ to, from: 'lea@example.org', text: 'It is urgent.', verified: false });
  await expect(messages(page)).toHaveCount(2, { timeout: SLOW });
  await mail.api(`${s.base}/conversations/${id}/participants`, { email: 'lea@example.org' });
  await expect(messages(page).nth(1)).toContainText('Sent by lea@example.org, before they took part in this conversation.', { timeout: SLOW });
  await expect(box(page).getByRole('note')).toContainText('Sender not verified: what came under lea@example.org may be from somebody else.');
  await timeline(page).evaluate((region) => (region.scrollTop = region.scrollHeight));
  await field(page).fill('Written before');
  await expect(send(page)).toBeEnabled();

  const { connections } = await mail.api(`${mail.letters}/connections`);
  await mail.api(`${mail.letters}/connections/${connections[0].id}/pause`, {});
  await expect(box(page)).toContainText('No reply can be sent to ana@example.org now. The connection that replies leave through cannot send', { timeout: SLOW });
  await expect(box(page)).not.toContainText('An email waits for a day');
  await expect(send(page)).toBeDisabled();
  await expect(field(page)).toHaveValue('Written before');
  await look(page, 'stuck');
  // Who reads it in the application is answered there, and the email waits.
  const ben = await person(browser, s, { userId: 'user_ben', name: 'Ben Okafor' });
  await open(page, s, (await ben.open('Hello?')).id);
  await expect(box(page)).toContainText('To Ben Okafor, in the app');
  await field(page).fill('Hello Ben');
  await expect(send(page)).toBeEnabled();
  await ben.close();
});

test('a reply leaves to nobody whom the box did not name: changed by a colleague, it is refused, and sent at the next press; one’s own change is read at once', async ({ page, request }) => {
  const { s, mail } = await start(page, request, 'whom');
  const { conversationId: id } = await mail.arrive();
  await open(page, s, id);
  await expect(box(page)).toContainText('To ana@example.org, by email.');
  await field(page).fill('For Ana alone');
  await expect(send(page)).toBeEnabled();
  // The page is a turn behind.
  let behind = true;
  await page.route(new RegExp(`/conversations/${id}(/reach)?(\\?.*)?$`), async (route) => {
    while (behind) await new Promise((resolve) => setTimeout(resolve, 100));
    return route.continue().catch(() => {});
  });
  await mail.api(`${s.base}/conversations/${id}/participants`, { email: 'lea@example.org' });
  const answer = page.waitForResponse((one) => one.url().endsWith('/replies') && one.request().method() === 'POST');
  await send(page).click();
  expect((await answer).status()).toBe(409);
  behind = false;
  await expect(box(page).getByRole('alert')).toContainText('Not sent: who receives the reply was changed', { timeout: SLOW });
  await expect(field(page)).toHaveValue('For Ana alone');
  await expect(box(page)).toContainText('Also to lea@example.org');
  await expect(replies(page)).toHaveCount(0);
  await send(page).click();
  await expect(replies(page)).toContainText('For Ana alone');
  await expect(box(page).getByRole('alert')).toHaveCount(0);

  await people(page).getByRole('button', { name: 'Remove lea@example.org' }).click();
  await dialog(page).getByRole('button', { name: 'Remove them' }).click();
  await expect(dialog(page)).toHaveCount(0);
  await field(page).fill('And this');
  await send(page).click();
  await expect(replies(page)).toHaveCount(2);
  await expect(replies(page).nth(1).getByRole('listitem')).toHaveCount(1, { timeout: SLOW });

  // A proposal is used from the timeline: who receives it stands there when the box is for a note.
  const { entries } = await held(page, s, id);
  expect((await request.put(`${s.base}/conversations/${id}/proposal`, { headers: { authorization: `Bearer ${s.secret}` }, data: { markdown: 'Proposed', lastSeen: entries.at(-1).position } })).ok()).toBe(true);
  const proposal = page.getByRole('region', { name: 'Proposed reply' });
  await expect(proposal).toBeVisible({ timeout: SLOW });
  await expect(proposal).not.toContainText('To ana@example.org');
  await box(page).getByRole('button', { name: 'Write a note' }).click();
  await expect(proposal).toContainText('To ana@example.org, by email.');
});

test('a message that cannot be shown, or that leaves its frame, harms nothing around it', async ({ page, request }) => {
  const { s, mail } = await start(page, request, 'escape');
  const { conversationId } = await mail.arrive({ html: '<p>Hello there</p>' });
  await open(page, s, conversationId);
  const shown = messages(page).getByRole('button', { name: 'Show as it was sent' });
  await shown.click();
  await expect(dialog(page).frameLocator('iframe').getByText('Hello there')).toBeVisible();
  await dialog(page).locator('iframe').evaluate((frame: HTMLIFrameElement) => (frame.srcdoc = '<p>Their page</p>'));
  await expect(dialog(page).getByRole('alert')).toContainText('tried to open another page');
  await expect(dialog(page).locator('iframe')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await page.evaluate(() => (DOMParser.prototype.parseFromString = () => { throw new Error('Not this one.'); }));
  await page.getByRole('button', { name: 'Write a note' }).click();
  await mail.arrive({ to: await mail.replyTo(conversationId), html: '<p>Another</p>', text: 'Another' });
  await expect(messages(page)).toHaveCount(2, { timeout: SLOW });
  await shown.nth(1).click();
  await expect(dialog(page).getByRole('alert')).toContainText('This message cannot be shown as it was sent.');
  await page.keyboard.press('Escape');
  await expect(messages(page).nth(1)).toContainText('Another');
});

test('somebody whom a merge brought twice is sent a reply again; what holds it is said; and nobody is added once nothing is linked', async ({ page, request, browser }) => {
  test.setTimeout(120_000);
  const { s, mail } = await start(page, request, 'twice');
  const first = (await mail.arrive()).conversationId;
  const second = (await mail.arrive({ subject: 'Again', headers: ['Cc: bob@example.net'] })).conversationId;
  for (const id of [first, second]) await mail.api(`${s.base}/conversations/${id}/participants`, { email: 'unknown@test.inlet' });
  const entryId = await mail.answer(first, 'We are looking.');
  await expect.poll(async () => (await mail.deliveries(first, entryId)).every(({ state }) => ['delivered', 'unknown', 'sent'].includes(state)), { timeout: SLOW }).toBe(true);
  await sql(`update support_deliveries set state = 'unknown', reason = null from support_participants p where p.id = participant_id and p.email = 'unknown@test.inlet' and entry_id = $1`, [entryId]);
  await mail.api(`${s.base}/conversations/${first}/merge`, { into: second, personMayReadAll: true });
  let isHeld = true;
  await page.route('**/reach', async (route) => {
    const answer = await route.fetch();
    return route.fulfill({ response: answer, json: { ...(await answer.json()), ...(isHeld ? { held: true } : {}) } });
  });
  await open(page, s, second);
  await expect(box(page)).toContainText('No email leaves now. The email database was restored from a backup');
  await replies(page).getByRole('button', { name: /Send again to unknown/ }).click();
  await expect(dialog(page)).toContainText('No email leaves now: a backup was restored.');
  await expect(dialog(page)).toContainText('Email goes through the test connection, which delivers nothing');
  await expect(dialog(page)).toContainText('It goes to unknown@test.inlet');
  isHeld = false;
  await dialog(page).getByRole('button', { name: 'Send it, they may receive it twice' }).click();
  await expect(dialog(page)).toHaveCount(0, { timeout: SLOW });
  await expect(timeline(page)).toContainText('sent a reply again by email');

  // Writing first says what keeps it from leaving before a word is written.
  const { connections } = await mail.api(`${mail.letters}/connections`);
  await mail.api(`${mail.letters}/connections/${connections[0].id}/pause`, {});
  await page.reload();
  await page.getByRole('button', { name: 'Write to somebody' }).click();
  await dialog(page).getByRole('radio', { name: 'By email' }).check();
  await expect(dialog(page)).toContainText('No email can be sent now. The connection that replies leave through cannot send');
  for (const [label, words] of [['Address', 'zoe@example.org'], ['Subject', 'Hi'], ['Message', 'Hi']] as const) await dialog(page).getByLabel(label, { exact: true }).fill(words);
  await expect(dialog(page).getByRole('button', { name: 'Send' })).toBeDisabled();
  await page.keyboard.press('Escape');

  // An address that a member gave is the team's word, whatever name the person typed.
  const zed = await person(browser, s, { name: 'Zed' });
  const { id } = await zed.open('Hello');
  const [them] = (await held(page, s, id)).participants;
  await mail.api(`${s.base}/conversations/${id}/participants/${them.id}`, { email: 'zed@example.org' }, 'PATCH');
  await open(page, s, id);
  await expect(panel(page)).toContainText(/zed@example\.org given by your team/);
  await zed.close();

  await open(page, s, second);
  await expect(messages(page).getByRole('button', { name: 'Add bob@example.net' })).toHaveCount(1);
  await mail.api(`${s.base}/channel?acceptLosingReplies=true`, undefined, 'DELETE');
  await page.reload();
  await expect(timeline(page)).toContainText('Copy to bob@example.net');
  await expect(messages(page).getByRole('button', { name: /^Add / })).toHaveCount(0);
});

test('a block says whom it would silence: the holder of an address that nobody proved, or an account alone', async ({ page, request, browser }) => {
  const { s, mail } = await start(page, request, 'whom to block');
  const path = await submission(request, s, mail, 'ana@example.org');
  const [, , feedbackDatabaseId, , submissionId] = path.split('/');
  const { conversationId } = await mail.api(`${s.base}/conversations`, { from: 'submission', feedbackDatabaseId, submissionId });
  await open(page, s, conversationId);
  await more(page, 'Block the person…');
  await expect(dialog(page)).toContainText('Nothing proves that whoever wrote this has that address. A block would silence the person who does have it');
  await expect(dialog(page)).toContainText('Mark as spam is enough');
  await page.keyboard.press('Escape');
  // One who is proven is blocked without it.
  await open(page, s, (await mail.arrive({ from: 'lea@example.org' })).conversationId);
  await more(page, 'Block the person…');
  await expect(dialog(page)).toContainText('goes to Filtered');
  await expect(dialog(page)).not.toContainText('Nothing proves');
  await page.keyboard.press('Escape');
  // An account with a mailbox: the one is blocked, and the other is not.
  const zed = await person(browser, s, { userId: 'user_zed', name: 'Zed' });
  const { id } = await zed.open('Hello');
  const [them] = (await held(page, s, id)).participants;
  await mail.api(`${s.base}/conversations/${id}/participants/${them.id}`, { email: 'zed@example.org' }, 'PATCH');
  await open(page, s, id);
  await more(page, 'Block the person…');
  await expect(dialog(page)).toContainText('zed@example.org can still begin conversations by email');
  await dialog(page).getByRole('link', { name: 'Settings, Blocked' }).click();
  await expect(dialog(page)).toHaveCount(0);
  await expect(page).toHaveURL(/tab=settings&panel=blocked/);
  await zed.close();
});

test('while it is looked up whether an email goes too, nothing is sent; where no email is linked, the application is the answer at once', async ({ page, request, browser }) => {
  const s = await seed(request, 'at once');
  const ana = await person(browser, s, { userId: 'user_ana', name: 'Ana Ruiz' });
  const { id } = await ana.open('Hello?');
  await signIn(page);
  await page.route('**/reach', () => {});
  await open(page, s, id);
  await expect(box(page)).toContainText('To Ana Ruiz, in the app. They will see this when they next open the app.');
  await field(page).fill('Hello Ana');
  await expect(send(page)).toBeEnabled();
  await linkMail(request, s);
  await page.reload();
  await expect(box(page)).toContainText('Looking up who would receive a reply to Ana Ruiz.');
  await expect(field(page)).toHaveValue('Hello Ana');
  await expect(send(page)).toBeDisabled();
  await ana.close();
});

test('writing first says that a restore holds email, before a word is written', async ({ page, request }) => {
  const { s } = await start(page, request, 'held first');
  await page.route('**/hold', async (route) => {
    const answer = await route.fetch();
    return route.fulfill({ response: answer, json: { ...(await answer.json()), emailDatabaseHeld: true } });
  });
  await page.goto(inbox(s));
  await page.getByRole('button', { name: 'Write to somebody' }).click();
  const words = 'No email leaves now: a backup was restored. It waits until an Admin releases it.';
  await expect(dialog(page)).not.toContainText(words);
  await dialog(page).getByRole('radio', { name: 'By email' }).check();
  await expect(dialog(page)).toContainText(words);
});

test('the message in the email log leads to the conversation, and shows neither its words nor a way to send it again', async ({ page, request }) => {
  const { s, mail } = await start(page, request, 'log');
  const { conversationId } = await mail.arrive();
  const entryId = await mail.answer(conversationId, 'A secret answer.');
  await expect.poll(async () => (await mail.deliveries(conversationId, entryId))[0]?.state, { timeout: SLOW }).toBe('delivered');
  await page.goto(`/email-databases/${mail.emailId}?tab=messages&panel=log`);
  const row = page.getByTestId('message-row').filter({ hasText: 'ana@example.org' });
  await expect(row).toContainText('Support');
  await expect(row).toContainText('Its words are in the conversation');
  await row.getByRole('link', { name: 'ana@example.org' }).click();
  const one = page.getByTestId('message-page');
  await expect(one).toContainText('Its words are in the conversation, and nowhere else.');
  await expect(one).not.toContainText('A secret answer.');
  await expect(one).not.toContainText('asked not to keep it');
  await expect(one.getByRole('button', { name: 'Send again' })).toHaveCount(0);
  await look(page, 'log');
  await one.getByRole('link', { name: 'Open the conversation' }).click();
  await expect(replies(page)).toContainText('A secret answer.');
});

const A = '0123456789abcdefghjkmnpqrstvwxyz';
const newId = (prefix: string) => `${prefix}_${Array.from({ length: 12 }, () => A[Math.floor(Math.random() * A.length)]).join('')}`;
/** A form with a text and an address, and one submission of it. */
async function submission(request: APIRequestContext, s: Seeded, mail: Mail, address: string | null) {
  const survey = (await mail.api(`/v1/projects/${s.projectId}/feedback-databases`, { name: `Contact ${Date.now()}` })).id as string;
  const [words, email] = [newId('el'), newId('el')];
  const draft = await mail.api(`/v1/feedback-databases/${survey}/form/draft`, { definition: { pages: [{ id: newId('pg'), elements: [{ id: words, type: 'text', label: 'What is it about?', required: true, multiline: true, maxLength: 500 }, { id: email, type: 'email', label: 'Your address', required: false }] }] } }, 'PUT');
  await mail.api(`/v1/feedback-databases/${survey}/form/publish`, { expectedRevision: draft.revision });
  const headers = { authorization: `Bearer ${s.publishable}` };
  const intent = await (await request.post(`/v1/feedback-databases/${survey}/submission-intents`, { headers, data: {} })).json();
  const done = await request.post(`/v1/feedback-databases/${survey}/submission-intents/${intent.intentId}/submit`, { headers: { ...headers, 'x-inlet-intent-token': intent.token }, data: { formVersion: 1, answers: { [words]: { value: 'How do I export my data?' }, ...(address ? { [email]: { value: address } } : {}) } } });
  expect(done.ok(), await done.text()).toBe(true);
  return `/databases/${survey}/submissions/${(await done.json()).submissionId}`;
}

test('a submission becomes a conversation, once, and shows where it stands; it says before when nobody could be answered', async ({ page, request, browser }) => {
  const { s, mail } = await start(page, request, 'submission');
  const [with_, without] = [await submission(request, s, mail, 'ana@example.org'), await submission(request, s, mail, null)];
  await page.goto(without);
  const card = page.getByRole('region', { name: 'Support', exact: true });
  await card.getByRole('button', { name: 'Open a conversation' }).click();
  await expect(dialog(page)).toContainText('Nobody can receive a reply: the submission holds no address.');
  await page.keyboard.press('Escape');

  await page.goto(with_);
  await card.getByRole('button', { name: 'Open a conversation' }).click();
  await expect(dialog(page)).toContainText('Nothing is sent');
  await expect(dialog(page)).not.toContainText('Nobody can receive');
  await look(page, 'open-from-submission');
  // The first answer is lost: asked again, it is the same conversation.
  let lost = true;
  await page.route(`**${s.base}/conversations`, async (route) => {
    if (!lost || route.request().method() !== 'POST') return route.continue();
    lost = false;
    await route.fetch();
    return route.abort();
  });
  await dialog(page).getByRole('button', { name: 'Open a conversation' }).click();
  await expect(dialog(page).getByRole('alert')).toContainText('Inlet did not answer');
  await dialog(page).getByRole('button', { name: 'Open a conversation' }).click();
  await expect(dialog(page)).toHaveCount(0);
  await expect(card).toContainText('New');
  await expect(card).toContainText('Unassigned');
  await expect(card.getByRole('button', { name: 'Open a conversation' })).toHaveCount(0);
  await expect(card.getByRole('link', { name: /^Conversation \d+$/ })).toBeFocused();
  await look(page, 'submission');
  await page.getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(dialog(page)).toContainText('The conversation that was opened from it stays');
  await page.keyboard.press('Escape');

  await card.getByRole('link', { name: /^Conversation \d+$/ }).click();
  await expect(messages(page)).toContainText('How do I export my data?');
  await expect(timeline(page)).toContainText('You opened it from a submission');
  await expect(box(page)).toContainText('To ana@example.org (claimed, not verified), by email.');
  await expect(panel(page)).toContainText('Opened from', { timeout: SLOW });
  const viewer = await memberPage(browser, request, s, 'viewer');
  // Of the support database alone: the submission is not theirs to read.
  await open(viewer, s, new URL(page.url()).searchParams.get('conversation')!);
  await expect(panel(viewer)).toContainText('A submission you cannot open', { timeout: SLOW });
  await viewer.context().close();
});

test('nothing of a stranger breaks the page: direction marks, two hundred characters, markup, at 390 and 1440, in both themes', async ({ page, request }) => {
  test.setTimeout(180_000);
  const { s, mail } = await start(page, request, 'hostile');
  const long = `${'a'.repeat(60)}.${'b'.repeat(3)}@${'very-long-label-of-a-domain-name.'.repeat(5)}example.org`;
  const subject = `\u202E<b>لا أستطيع الدفع</b> ${'VeryLongWordWithoutAnySpace'.repeat(5)}`;
  const { conversationId: id } = await mail.arrive({ from: `"\u202Eevil <script>alert(1)</script>" <${long}>`, returnPath: long, subject, text: `<img src=x onerror=alert(1)> ${'x'.repeat(400)}`, html: HTML, headers: [`Cc: ${long.replace('aaa', 'ccc')}, bob@example.net`], files: [{ name: `${'n'.repeat(180)}\u202Efdp.exe.pdf`, bytes: PDF }, { name: 'setup.exe', bytes: PROGRAM }, { name: 'photo.png', type: 'image/png', bytes: PNG }] });
  const to = await mail.replyTo(id);
  await mail.api(`${s.base}/conversations/${id}/participants`, { email: 'bounced@test.inlet' });
  const entryId = await mail.answer(id, 'We are looking into it.');
  await expect.poll(async () => (await mail.deliveries(id, entryId)).every(({ state }) => ['delivered', 'bounced'].includes(state)), { timeout: SLOW }).toBe(true);
  await mail.arrive({ to, from: 'lea@example.org', text: 'I am a colleague.\r\n\r\n-- \r\nLea', verified: false });
  await mail.arrive({ to, from: long, text: 'Buy.', spam: true });
  const shots = process.env.INLET_SHOTS;
  for (const theme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: theme });
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 900 });
      const shot = async (name: string) => {
        await page.waitForTimeout(250);
        await expect.poll(() => page.evaluate(unreadable), `${name}, ${theme}, ${width}`).toEqual([]);
        if (shots) await page.screenshot({ path: `${shots}/${theme}-${width}-${name}.png` });
      };
      await open(page, s, id);
      await expect(box(page)).toContainText('by email');
      await expect(messages(page)).toHaveCount(3);
      await timeline(page).evaluate((region) => (region.scrollTop = 0));
      await shot('top');
      await timeline(page).evaluate((region) => (region.scrollTop = region.scrollHeight));
      await shot('end');
      await messages(page).first().getByRole('button', { name: 'Show as it was sent' }).click();
      await expect(dialog(page).frameLocator('iframe').getByText('Dear team')).toBeVisible();
      await shot('html');
      await page.keyboard.press('Escape');
      if (width === 390) await page.goto(inbox(s, `&view=all&conversation=${id}&about=1`));
      await expect(people(page)).toContainText('bounced@test.inlet');
      await expect(panel(page)).toContainText('A reply from a conversation');
      await shot('people');
      await people(page).getByRole('button', { name: 'Add somebody' }).click();
      await shot('add');
      await page.keyboard.press('Escape');
    }
  }
});
