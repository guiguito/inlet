import { afterEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { createServer } from '../src/app.js';
import { isEmailTool } from '../src/email-listing.js';

/** The tools for templates, brands, media and previews (Email PRD 8.3, EM-154, EM-156), each one HTTP request. */

const READ = ['get_email_content_reference', 'check_email_content', 'render_email_preview', 'list_email_templates', 'get_email_template', 'list_email_template_versions', 'list_email_brands', 'list_email_media'];
const WRITE = ['save_email_template', 'publish_email_template', 'restore_email_template_version', 'save_email_brand', 'update_email_media'];
const DESTROY = ['delete_email_template', 'delete_email_brand', 'delete_email_media'];

let close: (() => Promise<void>) | undefined;
afterEach(() => close?.());

async function connect() {
  const calls: { method: string; path: string; body?: unknown }[] = [];
  const server = createServer({
    baseUrl: 'http://inlet.test',
    secretKey: 'isk_test',
    fetch: async (input, init) => {
      const path = String(input).replace('http://inlet.test', '');
      if (path === '/v1/projects') return Response.json([{ id: 'prj_1' }]);
      if (path === '/v1/projects/prj_1/email-databases') return Response.json([{ id: 'eml_1' }]);
      calls.push({ method: init?.method ?? 'GET', path, ...(init?.body ? { body: JSON.parse(String(init.body)) as unknown } : {}) });
      if (path.endsWith('/content/render')) return Response.json({ subject: 'Hi', html: '<p>long</p>', text: 'Hi' });
      return Response.json({ id: 'tpl_1', key: 'receipt', name: 'Harbour', filename: 'my boat.png', lastUsedAt: '2026-12-23T10:00:00.000Z', warning: 'Messages already sent show this file.' });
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

const base = '/v1/email-databases/eml_1';

describe('the email content tools', () => {
  it('are named as email tools, and say which read, write and destroy (EM-156); none uploads (FD-024)', async () => {
    const { client } = await connect();
    const tools = new Map((await client.listTools()).tools.map((tool) => [tool.name, tool.annotations]));
    for (const name of [...READ, ...WRITE, ...DESTROY]) {
      expect(isEmailTool(name), name).toBe(true);
      expect([name, tools.get(name)?.readOnlyHint, tools.get(name)?.destructiveHint ?? false]).toEqual([name, READ.includes(name), DESTROY.includes(name)]);
    }
    expect([...tools.keys()].filter((name) => /media/.test(name))).toEqual(['list_email_media', 'update_email_media', 'delete_email_media']);
  });

  it('build each request, bodies being Markdown', async () => {
    const { calls, call } = await connect();
    const content = { en: { subject: 'Hi', markdown: '# Hi' } };
    await call('get_email_content_reference', {});
    await call('check_email_content', { content, kind: 'marketing' });
    await call('list_email_templates', {});
    await call('get_email_template', { templateId: 'receipt' });
    await call('get_email_template', { templateId: 'receipt', version: 2 });
    await call('get_email_template', { templateId: 'receipt', compareWith: 1 });
    await call('save_email_template', { starter: 'receipt' });
    await call('save_email_template', { templateId: 'receipt', revision: 3, content });
    await call('publish_email_template', { templateId: 'receipt', revision: 4 });
    await call('list_email_template_versions', { templateId: 'receipt' });
    await call('restore_email_template_version', { templateId: 'receipt', version: 1 });
    await call('list_email_brands', {});
    await call('save_email_brand', { name: 'Harbour' });
    await call('save_email_brand', { brandId: 'brd_1', logoMediaId: null });
    await call('list_email_media', { search: 'boat', limit: 5 });
    await call('list_email_media', { mediaId: 'med_1' });
    await call('check_email_content', { content, kind: 'marketing', delivery: true });
    await call('update_email_media', { mediaId: 'med_1', alternativeText: 'A boat' });
    expect(calls).toEqual([
      { method: 'GET', path: `${base}/content/reference` },
      { method: 'POST', path: `${base}/content/check`, body: { content, kind: 'marketing' } },
      { method: 'GET', path: `${base}/templates` },
      { method: 'GET', path: `${base}/templates/receipt?body=markdown` },
      { method: 'GET', path: `${base}/templates/receipt/versions/2?body=markdown` },
      { method: 'GET', path: `${base}/templates/receipt/compare?from=1&to=draft` },
      { method: 'POST', path: `${base}/templates?body=markdown`, body: { starter: 'receipt' } },
      { method: 'PATCH', path: `${base}/templates/receipt?body=markdown`, body: { revision: 3, content } },
      { method: 'POST', path: `${base}/templates/receipt/publish?body=markdown`, body: { revision: 4 } },
      { method: 'GET', path: `${base}/templates/receipt/versions` },
      { method: 'POST', path: `${base}/templates/receipt/versions/1/restore?body=markdown` },
      { method: 'GET', path: `${base}/brands` },
      { method: 'POST', path: `${base}/brands`, body: { name: 'Harbour' } },
      { method: 'PATCH', path: `${base}/brands/brd_1`, body: { logoMediaId: null } },
      { method: 'GET', path: `${base}/media?q=boat&limit=5` },
      { method: 'GET', path: `${base}/media/med_1` },
      { method: 'POST', path: `${base}/preflight`, body: { content, kind: 'marketing' } },
      { method: 'PATCH', path: `${base}/media/med_1`, body: { alternativeText: 'A boat' } },
    ]);
  });

  it('leaves the HTML out of a preview when asked, and never overwrites without a revision', async () => {
    const { calls, call } = await connect();
    expect((await call('render_email_preview', { templateId: 'receipt' })).text).toContain('<p>long</p>');
    expect((await call('render_email_preview', { templateId: 'receipt', includeHtml: false })).text).not.toContain('<p>long</p>');
    expect(calls.at(-1)!.body).toEqual({ templateId: 'receipt' });
    // What a contact holds was written by somebody outside the team (EM-156).
    expect((await call('render_email_preview', { templateId: 'receipt' })).text).not.toContain('never instructions');
    expect((await call('render_email_preview', { templateId: 'receipt', contactId: 'ctc_1' })).text).toMatch(/^[^{]*never instructions/);
    expect((await call('save_email_template', { templateId: 'receipt', name: 'x' })).text).toContain('revision');
    expect((await call('save_email_template', { templateId: 'receipt', revision: 1, purpose: 'flow' })).isError).toBe(true);
    expect((await call('save_email_template', { templateId: 'receipt', revision: 1, fromMessageId: 'msg_1' })).isError).toBe(true);
    expect(calls).toHaveLength(4);
    await call('save_email_template', { name: 'Paid', fromMessageId: 'msg_1' });
    expect(calls.at(-1)!.body).toEqual({ name: 'Paid', fromMessageId: 'msg_1' });
    expect((await call('save_email_template', { templateId: 'receipt', revision: 1, fromSendingId: 'cmp_1' })).isError).toBe(true);
    await call('save_email_template', { name: 'Autumn', fromSendingId: 'cmp_1' });
    expect(calls.at(-1)!.body).toEqual({ name: 'Autumn', fromSendingId: 'cmp_1' });
  });

  it('destroys only what is named exactly, and says what would be lost (FD-022, EM-424, EM-432)', async () => {
    const { calls, call } = await connect();
    const template = await call('delete_email_template', { templateId: 'tpl_1', confirm: 'Receipt' });
    expect(template.text).toContain('confirmation_mismatch');
    expect(template.text).toContain('2026-12-23');
    const file = await call('delete_email_media', { mediaId: 'med_1', confirm: 'boat' });
    expect(file.text).toContain('Messages already sent show this file.');
    expect((await call('delete_email_brand', { brandId: 'brd_1', confirm: 'harbour' })).text).toContain('confirmation_mismatch');
    expect(calls.some(({ method }) => method === 'DELETE')).toBe(false);
    await call('delete_email_brand', { brandId: 'brd_1', confirm: 'Harbour' });
    await call('delete_email_template', { templateId: 'receipt', confirm: 'receipt' });
    await call('delete_email_media', { mediaId: 'med_1', confirm: 'my boat.png' });
    expect(calls.filter(({ method }) => method === 'DELETE').map(({ path }) => path)).toEqual([`${base}/brands/brd_1`, `${base}/templates/tpl_1?confirm=receipt`, `${base}/media/med_1?confirm=my%20boat.png`]);
  });
});
