import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { Client } from 'pg';
import { E2E } from '../env';

/** Two claims of the interface that the acceptance audit found without a browser test (docs/plans/email-release-10-acceptance.md). */

test.use({ viewport: { width: 1440, height: 900 }, permissions: ['clipboard-read', 'clipboard-write'] });

async function signedIn(page: Page, request: APIRequestContext): Promise<string> {
  const admin = { email: E2E.adminEmail, password: E2E.adminPassword };
  await request.post('/v1/auth/sign-in', { data: admin });
  await page.request.post('/v1/auth/sign-in', { data: admin });
  const { id: projectId } = await (await request.post('/v1/projects', { data: { name: `Gaps ${Date.now()}` } })).json();
  return (await (await request.post(`/v1/projects/${projectId}/email-databases`, { data: { name: 'Harbour mail' } })).json()).id;
}

test('the deletion dialog says until when unsubscribe links are required, once marketing was sent in the last 60 days (EM-005)', async ({ page, request }) => {
  const id = await signedIn(page, request);
  const open = async () => {
    await page.goto(`/email-databases/${id}?tab=settings`);
    await page.getByRole('button', { name: 'Delete', exact: true }).click();
    const dialog = page.getByRole('alertdialog').or(page.getByRole('dialog'));
    await expect(dialog).toContainText('can no longer unsubscribe through their links');
    return dialog;
  };
  await expect(await open()).not.toContainText('Marketing messages were sent');

  // Marketing comes with Release 11: its figures are staged as it will write them.
  const day = (offset: number) => new Date(Date.now() + offset * 86_400_000);
  const db = new Client({ connectionString: `postgresql://inlet:inlet@127.0.0.1:5433/${E2E.database}` });
  await db.connect();
  try {
    await db.query(`insert into email_counters (email_database_id, sending_id, dimension, day, stream, sending_kind, on_test_connection, accepted) values ($1, 'cmp_1', 'total', $2, 'marketing', 'campaign', false, 3)`, [id, day(-20).toISOString().slice(0, 10)]);
  } finally {
    await db.end();
  }
  const dialog = await open();
  await expect(dialog).toContainText('Marketing messages were sent in the last 60 days. Several countries require their unsubscribe links to work for 30 to 60 days; that no longer applies from');
  // The day 60 after the last of them, as the browser writes a date.
  const until = await page.evaluate((iso) => new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }), day(40).toISOString());
  await expect(dialog).toContainText(`no longer applies from ${until}.`);
});

test('a picture pasted in the editor goes after the block with the cursor, with its alternative text (EM-406)', async ({ page, request }) => {
  const id = await signedIn(page, request);
  const at = `/v1/email-databases/${id}`;
  const template = await (await request.post(`${at}/templates`, { data: { name: 'Hats', purpose: 'transactional', content: { en: { format: 'blocks', subject: 'Hello', markdown: 'First\n\nSecond' } } } })).json();
  await page.goto(`/email-databases/${id}?tab=messages&panel=templates&open=${template.id}`);
  const body = page.getByTestId('block-editor');
  await body.getByRole('textbox', { name: 'Text' }).first().click();

  // Through the clipboard of the browser, as a screenshot arrives.
  await page.evaluate(async () => {
    const canvas = Object.assign(document.createElement('canvas'), { width: 40, height: 30 });
    canvas.getContext('2d')!.fillRect(0, 0, 40, 30);
    const png = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': png! })]);
  });
  await page.keyboard.press('ControlOrMeta+v');
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('The file becomes public');
  // Nothing is public before the person says so.
  expect((await (await request.get(`${at}/media`)).json()).media).toHaveLength(0);
  await dialog.getByLabel('Alternative text').fill('A black hat');
  await dialog.getByRole('button', { name: 'Add the picture' }).click();
  await expect(body.locator('[data-type="image"]').getByLabel('Alternative text')).toHaveValue('A black hat');
  await expect(page.getByTestId('save-state')).toHaveText('Saved', { timeout: 15_000 });
  const { blocks } = (await (await request.get(`${at}/templates/${template.id}`)).json()).content.en;
  expect(blocks.map(({ type }: { type: string }) => type)).toEqual(['text', 'image', 'text']);
  const { media } = await (await request.get(`${at}/media`)).json();
  expect(media).toHaveLength(1);
  expect(blocks[1]).toMatchObject({ src: media[0].url, alt: 'A black hat' });
});
