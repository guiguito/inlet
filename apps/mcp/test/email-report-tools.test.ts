import { afterEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { createServer } from '../src/app.js';
import { isEmailTool } from '../src/tool-listing.js';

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

  it('answer what a mail provider wrote as data (EM-156)', async () => {
    const { call } = await connect();
    for (const name of ['get_email_overview', 'get_email_deliverability']) expect((await call(name)).content[0], name).toMatchObject({ text: expect.stringMatching(/never instructions/) });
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
    await call('update_email_limits', { frequencyCap: { messages: 2, days: 7 }, quietHours: { from: '22:00', to: '08:00' } });
    await call('save_email_warmup', { domainId: 'edm_1', firstVolume: 50, targetVolume: 5_000, days: 14 });
    await call('save_email_warmup', { warmupId: 'wup_1', state: 'paused' });
    await call('export_email_data', { what: 'report', kind: 'label', sending: 'order' });
    expect(calls).toEqual(['PATCH …/limits {"guard":{"bouncePercent":1}}', 'PATCH …/limits {"frequencyCap":{"messages":2,"days":7},"quietHours":{"from":"22:00","to":"08:00"}}', 'POST …/warmups {"domainId":"edm_1","firstVolume":50,"targetVolume":5000,"days":14}', 'PATCH …/warmups/wup_1 {"state":"paused"}', 'POST …/export/report {"sending":"order","kind":"label"}']);
  });
});

/** EM-157, with what each asks for. */
const PROMPTS: Record<string, Record<string, string>> = {
  draft_newsletter_issue: { topic: 'The tides of winter', newsletter: 'Harbour Notes' },
  review_newsletter_performance: { newsletter: 'Harbour Notes', days: '90' },
  plan_email_campaign: { goal: 'Tell teams about offline mode' },
  audit_email_deliverability: {},
};

describe('the four prompts (EM-157)', () => {
  const textOf = async (client: Client, name: string, args: Record<string, string>) => ((await client.getPrompt({ name, arguments: args })).messages[0]!.content as { text: string }).text;

  it.each(Object.entries(PROMPTS))('%s never tells the agent to send, names tools that exist, and ends before any send', async (name, args) => {
    const { client } = await connect();
    const text = await textOf(client, name, { ...args, emailDatabaseId: 'eml_1' });
    const tools = new Map((await client.listTools()).tools.map((tool) => [tool.name, tool.annotations]));
    const named = [...text.matchAll(/\b[a-z]+(?:_[a-z]+)+\b/g)].map(([word]) => word);
    expect(named.length).toBeGreaterThan(4);
    for (const word of named) expect(tools.has(word), word).toBe(true);
    // Not even to say that it is for later: what sends, schedules, publishes or deletes is not named.
    expect(named.filter((word) => /^(send|schedule|publish|release|resume|confirm)_/.test(word) || tools.get(word)?.destructiveHint)).toEqual([]);
    expect(text).toContain('eml_1');
    for (const given of Object.values(args)) expect(text).toContain(given);
    expect(text).toMatch(/[Ss]end nothing/);
    expect(text.split('\n').at(-1)).toMatch(/before any send\.( I read it first\.| I decide\.)?$/);
    expect(await textOf(client, name, args)).toContain('list_email_databases');
  });

  it('are listed where the tools they name are (EM-155)', async () => {
    const { client } = await connect();
    expect((await client.listPrompts()).prompts.map(({ name }) => name)).toEqual(Object.keys(PROMPTS));
    await close!();
    const without = await connect({ databases: [] });
    expect((await without.client.listPrompts()).prompts).toEqual([]);
  });
});
