import { expect, test } from '@playwright/test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { E2E } from '../env';

/**
 * What a backend and an agent do with many contacts (Email PRD EM-017, EM-022, EM-060, EM-143), against
 * the running server and its own worker: a file of 12 MB, which goes to object storage in parts.
 */
test('a backend imports a file, counts a segment, tags it and takes everything out again; an agent deletes some', async ({ request, playwright }) => {
  test.setTimeout(120_000);
  expect((await request.post('/v1/auth/sign-in', { data: { email: E2E.adminEmail, password: E2E.adminPassword } })).status()).toBe(200);
  const projectId = (await (await request.post('/v1/projects', { data: { name: `Audience ${Date.now()}` } })).json()).id as string;
  const databaseId = (await (await request.post(`/v1/projects/${projectId}/email-databases`, { data: { name: 'Harbour' } })).json()).id as string;
  const secret = (await (await request.post(`/v1/projects/${projectId}/credentials`, { data: { type: 'secret', label: 'backend' } })).json()).secret as string;
  const backend = await playwright.request.newContext({ baseURL: E2E.baseUrl, extraHTTPHeaders: { authorization: `Bearer ${secret}` } });
  const at = (path: string) => `/v1/email-databases/${databaseId}${path}`;

  // 300 people, and a long note that nobody maps.
  const note = 'x'.repeat(40_000);
  const rows = Array.from({ length: 300 }, (_, i) => `p${i}@example.com;"Zoé; ${i}";${i % 3 === 0 ? 'unsubscribed' : 'active'};${note}`);
  const uploaded = await backend.post(at('/imports'), { multipart: { file: { name: 'people.csv', mimeType: 'text/csv', buffer: Buffer.from(`\uFEFFemail;first name;status;note\r\n${rows.join('\r\n')}\r\n`) } } });
  expect(uploaded.status(), await uploaded.text()).toBe(201);
  const { id: importId, bytes, preview } = await uploaded.json();
  expect(bytes).toBeGreaterThan(12_000_000);
  expect(preview.columns.map((column: { proposed: { to: string } | null }) => column.proposed?.to ?? null)).toEqual(['address', 'firstName', 'status', null]);
  expect((await backend.post(at(`/imports/${importId}/start`), { data: { list: 'product-updates', consent: 'Our former tool, double opt-in' } })).status()).toBe(202);
  await expect.poll(async () => (await (await backend.get(at(`/imports/${importId}`))).json()).state, { timeout: 60_000 }).toBe('finished');
  expect((await (await backend.get(at(`/imports/${importId}`))).json()).counts).toEqual({ created: 300, updated: 0, unchanged: 0, refused: 0, leftAlone: 0 });

  const definition = { groups: [{ rules: [{ field: 'list', list: 'product-updates', operator: 'equals', value: 'subscribed' }, { field: 'firstName', operator: 'starts_with', value: 'zoé; 1' }] }] };
  const segment = await (await backend.post(at('/segments'), { data: { name: 'Ones', definition } })).json();
  const { total } = await (await backend.post(at('/segments/preview'), { data: { segmentId: segment.id } })).json();
  // 1, 10 to 19 and 100 to 199, without the multiples of three.
  expect(total).toBe(Array.from({ length: 300 }, (_, i) => i).filter((i) => String(i).startsWith('1') && i % 3 !== 0).length);
  const bulk = { filter: { segment: segment.id }, action: { do: 'add_tags', tags: ['ones'] } };
  expect(await (await backend.post(at('/contacts/bulk'), { data: bulk })).json()).toMatchObject({ contacts: total, started: false });
  expect(await (await backend.post(at('/contacts/bulk'), { data: { ...bulk, confirmContactCount: total } })).json()).toMatchObject({ changed: total, nextCursor: null });

  const csv = await backend.get(at('/export/contacts?tag=ones'));
  expect(csv.headers()['content-disposition']).toMatch(/attachment; filename="inlet-eml_.*-contacts-.*\.csv"/);
  expect((await csv.text()).trimEnd().split('\r\n')).toHaveLength(total + 1);
  expect((await (await backend.get(at('/export/suppressions?format=json'))).json()).suppressions).toHaveLength(100);

  const agent = new Client({ name: 'e2e', version: '0' });
  await agent.connect(new StreamableHTTPClientTransport(new URL('/v1/mcp', E2E.baseUrl), { requestInit: { headers: { authorization: `Bearer ${secret}` } } }));
  const call = async (name: string, args: Record<string, unknown>) => {
    const answer = (await agent.callTool({ name, arguments: { emailDatabaseId: databaseId, ...args } })) as { content: { text: string }[]; isError?: boolean };
    return { isError: answer.isError ?? false, text: answer.content.at(-1)!.text };
  };
  const remove = { filter: { tag: 'ones' }, action: { do: 'delete' } };
  expect(JSON.parse((await call('bulk_edit_email_contacts', remove)).text)).toMatchObject({ contacts: total, started: false });
  expect((await call('bulk_edit_email_contacts', { ...remove, confirmContactCount: total + 1 })).text).toContain('recipient_count_mismatch');
  expect(JSON.parse((await call('bulk_edit_email_contacts', { ...remove, confirmContactCount: total })).text)).toMatchObject({ changed: total });
  expect(JSON.parse((await call('export_email_data', { what: 'contacts', limit: 1_000 })).text).items).toHaveLength(300 - total);
  await agent.close();
  await backend.dispose();
});
