import { afterEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { createServer } from '../src/app.js';
import { isEmailTool } from '../src/email-listing.js';

/** Reports, deliverability, limits and warm-up (Email PRD 8.3), and the prompt "audit deliverability" (EM-157). */

let close: (() => Promise<void>) | undefined;
afterEach(() => close?.());

async function connect({ databases = [{ id: 'eml_1' }] as unknown[] } = {}) {
  const calls: string[] = [];
  const server = createServer({
    baseUrl: 'http://inlet.test',
    secretKey: 'isk_test',
    fetch: async (input, init) => {
      const path = String(input).replace('http://inlet.test', '');
      if (path === '/v1/projects') return Response.json([{ id: 'prj_1' }]);
      if (path === '/v1/projects/prj_1/email-databases') return Response.json(databases);
      calls.push(`${init?.method ?? 'GET'} ${path.replace('/v1/email-databases/eml_1', '…')}${init?.body ? ` ${String(init.body)}` : ''}`);
      return Response.json({ warmups: [] });
    },
  });
  const client = new Client({ name: 'test', version: '0' });
  const [near, far] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(far), client.connect(near)]);
  close = async () => {
    await client.close();
    await server.close();
  };
  const call = async (name: string, args: Record<string, unknown> = {}) => (await client.callTool({ name, arguments: { emailDatabaseId: 'eml_1', ...args } })) as CallToolResult;
  return { client, calls, call };
}

describe('the email report tools', () => {
  it('say what they do: three only read, and none destroys', async () => {
    const { client } = await connect();
    const tools = new Map((await client.listTools()).tools.map((tool) => [tool.name, tool.annotations]));
    for (const name of ['get_email_overview', 'get_email_report', 'get_email_deliverability']) expect([isEmailTool(name), tools.get(name)?.readOnlyHint], name).toEqual([true, true]);
    for (const name of ['update_email_limits', 'save_email_warmup']) expect(tools.get(name), name).toMatchObject({ readOnlyHint: false, destructiveHint: false });
  });

  it('make the requests of the API', async () => {
    const { calls, call } = await connect();
    await call('get_email_overview', { preset: 'last7Days' });
    await call('get_email_report');
    await call('get_email_report', { kind: 'label', sending: 'a/b c', from: '2026-01-01', to: '2026-01-31' });
    await call('get_email_report', { sending: 'tpl_1', view: 'hours', preset: 'today' });
    await call('get_email_report', { sending: 'tpl_1', view: 'time_to_click', testConnection: true });
    await call('get_email_report', { view: 'compare' });
    await call('get_email_report', { view: 'recipient_domains', domain: 'gmail.com' });
    expect(calls.splice(0)).toEqual([
      'GET …/overview?preset=last7Days', 'GET …/reports/transactional', 'GET …/reports/label/a%2Fb%20c?from=2026-01-01&to=2026-01-31', 'GET …/reports/transactional/tpl_1/hours?preset=today', 'GET …/reports/transactional/tpl_1/time-to-click?test=true',
      'GET …/history/sendings?kind=transactional', 'GET …/history/recipient-domains?domain=gmail.com',
    ]);
    expect((await call('get_email_report', { view: 'hours' })).isError).toBe(true);
    await call('get_email_deliverability');
    expect(calls.splice(0)).toEqual(['GET …/deliverability', 'GET …/limits', 'GET …/warmups']);
    await call('update_email_limits', { bouncePercent: 1 });
    await call('save_email_warmup', { domainId: 'edm_1', firstVolume: 50, targetVolume: 5_000, days: 14 });
    await call('save_email_warmup', { warmupId: 'wup_1', state: 'paused' });
    await call('export_email_data', { what: 'report', kind: 'label', sending: 'order' });
    expect(calls).toEqual(['PATCH …/limits {"guard":{"bouncePercent":1}}', 'POST …/warmups {"domainId":"edm_1","firstVolume":50,"targetVolume":5000,"days":14}', 'PATCH …/warmups/wup_1 {"state":"paused"}', 'POST …/export/report {"sending":"order","kind":"label"}']);
  });
});

describe('the prompt that audits deliverability (EM-157)', () => {
  const textOf = async (client: Client, args: Record<string, string> = {}) => ((await client.getPrompt({ name: 'audit_email_deliverability', arguments: args })).messages[0]!.content as { text: string }).text;

  it('names tools that exist, none that sends, and ends before any send', async () => {
    const { client } = await connect();
    const text = await textOf(client, { emailDatabaseId: 'eml_1' });
    const tools = new Map((await client.listTools()).tools.map((tool) => [tool.name, tool.annotations]));
    const named = [...text.matchAll(/\b[a-z]+(?:_[a-z]+)+\b/g)].map(([name]) => name).filter((name) => name !== 'eml_1');
    expect(named.length).toBeGreaterThan(6);
    for (const name of named) expect(tools.has(name), name).toBe(true);
    expect(named.filter((name) => name.startsWith('send_') || tools.get(name)?.destructiveHint)).toEqual([]);
    expect(text).toContain('eml_1');
    expect(text).toMatch(/end with your proposals, before any send\.$/);
    expect(await textOf(client)).toContain('list_email_databases');
  });

  it('is listed where the tools it names are (EM-155)', async () => {
    const { client } = await connect();
    expect((await client.listPrompts()).prompts.map(({ name }) => name)).toEqual(['audit_email_deliverability']);
    await close!();
    const without = await connect({ databases: [] });
    expect((await without.client.listPrompts()).prompts).toEqual([]);
  });
});
