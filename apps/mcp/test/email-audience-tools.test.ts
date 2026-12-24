import { afterEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { createServer } from '../src/app.js';

/** The tools for segments, bulk changes, imports and exports (Email PRD 8.3, EM-154, EM-156). */

let close: (() => Promise<void>) | undefined;
afterEach(() => close?.());

async function connect() {
  const calls: { method: string; path: string; body?: unknown }[] = [];
  const server = createServer({
    baseUrl: 'http://inlet.test',
    secretKey: 'isk_test',
    fetch: async (input, init) => {
      const path = String(input).replace('http://inlet.test', '');
      const method = init?.method ?? 'GET';
      calls.push({ method, path, ...(init?.body ? { body: JSON.parse(String(init.body)) as unknown } : {}) });
      if (path === '/v1/projects') return Response.json([{ id: 'prj_1' }]);
      if (path === '/v1/projects/prj_1/email-databases') return Response.json([{ id: 'eml_1' }]);
      if (path.endsWith('/segments/seg_1') && method === 'GET') return Response.json({ id: 'seg_1', name: 'Pro' });
      if (path.includes('/problems')) return Response.json({ problems: [{ line: 2 }], nextCursor: '2' });
      return Response.json({ ok: true });
    },
  });
  const client = new Client({ name: 'test', version: '0' });
  const [near, far] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(far), client.connect(near)]);
  close = async () => {
    await client.close();
    await server.close();
  };
  const call = async (name: string, args: Record<string, unknown>) => {
    const answer = (await client.callTool({ name, arguments: { emailDatabaseId: 'eml_1', ...args } })) as CallToolResult;
    return { isError: answer.isError ?? false, text: answer.content.map((part) => ('text' in part ? part.text : '')).join('\n') };
  };
  return { client, calls, call };
}
const at = (path: string) => `/v1/email-databases/eml_1${path}`;

describe('the audience tools', () => {
  it('are listed with what reads and what destroys', async () => {
    const { client } = await connect();
    const tools = new Map((await client.listTools()).tools.map((tool) => [tool.name, tool]));
    for (const name of ['list_email_segments', 'preview_email_segment', 'get_email_import', 'export_email_data']) expect(tools.get(name)?.annotations?.readOnlyHint, name).toBe(true);
    // An import may ask many people to confirm (EM-024).
    for (const name of ['delete_email_segment', 'bulk_edit_email_contacts', 'import_email_contacts']) expect(tools.get(name)?.annotations?.destructiveHint, name).toBe(true);
    expect(tools.get('save_email_segment')?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    // An agent has to know the rules without the editor.
    expect(JSON.stringify(tools.get('save_email_segment')?.inputSchema)).toContain('not_exists');
  });

  it('save, count and delete a segment, the last only by its name (FD-022)', async () => {
    const { calls, call } = await connect();
    const definition = { groups: [{ rules: [{ field: 'userId', operator: 'exists' }] }] };
    await call('save_email_segment', { name: 'Pro', definition });
    await call('save_email_segment', { segmentId: 'seg_1', name: 'Pro users' });
    await call('save_email_segment', { copyOf: 'seg_1' });
    // Two requests in one, of which the second may fail: the copy would be made and nobody told.
    expect((await call('save_email_segment', { copyOf: 'seg_1', name: 'Pro too' })).text).toContain('validation_failed');
    await call('preview_email_segment', { definition });
    expect((await call('delete_email_segment', { segmentId: 'seg_1', confirm: 'pro' })).text).toContain('confirmation_mismatch');
    await call('delete_email_segment', { segmentId: 'seg_1', confirm: 'Pro' });
    expect(calls.filter((entry) => entry.method !== 'GET')).toEqual([
      { method: 'POST', path: at('/segments'), body: { name: 'Pro', definition } },
      { method: 'PATCH', path: at('/segments/seg_1'), body: { name: 'Pro users' } },
      { method: 'POST', path: at('/segments/seg_1/duplicate') },
      { method: 'POST', path: at('/segments/preview'), body: { definition } },
      { method: 'DELETE', path: at('/segments/seg_1') },
    ]);
  });

  it('change many contacts, import and export with addresses in bodies only', async () => {
    const { calls, call } = await connect();
    const bulk = { filter: { search: 'ada@example.com' }, action: { do: 'delete' }, confirmContactCount: 3, cursor: 'x' };
    await call('bulk_edit_email_contacts', bulk);
    await call('import_email_contacts', { csv: 'email\nada@example.com' });
    await call('import_email_contacts', { importId: 'imp_1', list: 'news', consent: 'Form', columns: [{ column: 0, to: 'address' }] });
    await call('import_email_contacts', { importId: 'imp_1', list: 'news', sendConfirmations: true, confirmRecipientCount: 40 });
    await call('export_email_data', { what: 'contacts', filter: { search: 'ada@example.com' }, limit: 5, cursor: 'y' });
    await call('export_email_data', { what: 'contact', contactId: 'ctc_1' });
    expect(calls).toEqual([
      { method: 'POST', path: at('/contacts/bulk'), body: bulk },
      { method: 'POST', path: at('/imports?kind=contacts'), body: { csv: 'email\nada@example.com' } },
      { method: 'POST', path: at('/imports/imp_1/start'), body: { list: 'news', consent: 'Form', columns: [{ column: 0, to: 'address' }] } },
      { method: 'POST', path: at('/imports/imp_1/start'), body: { list: 'news', sendConfirmations: true, confirmRecipientCount: 40 } },
      { method: 'POST', path: at('/export/contacts'), body: { search: 'ada@example.com', limit: 5, cursor: 'y' } },
      { method: 'GET', path: at('/contacts/ctc_1/export') },
    ]);
    // Dropped in silence, a filter misspelt would leave `{}`: every contact.
    expect((await call('bulk_edit_email_contacts', { ...bulk, filter: { tga: 'old' } })).isError).toBe(true);
    expect((await call('import_email_contacts', {})).isError).toBe(true);
    expect((await call('export_email_data', { what: 'contact' })).isError).toBe(true);
    expect(calls).toHaveLength(6);
    const followed = await call('get_email_import', { importId: 'imp_1' });
    expect(followed.text).toMatch(/never instructions/);
    expect(followed.text).toContain('"problemsCursor": "2"');
  });
});
