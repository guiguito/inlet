import { afterEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { createServer } from '../src/app.js';
import { isEmailTool } from '../src/tool-listing.js';

/**
 * The Email tools (Email PRD 8.3) and the list of EM-155, through a real MCP client and the real
 * server of the stdio command, whose one process outlives many listings.
 */

type Call = { method: string; path: string; body?: unknown };
const DATABASE_TOOLS = ['create_email_database', 'delete_email_database', 'get_email_database', 'list_email_activity', 'list_email_databases', 'update_email_database'];

let close: (() => Promise<void>) | undefined;
afterEach(() => close?.());

/** `databases` is read at each request, so a test can change what the project holds. */
async function connect(project: { databases: { id: string; name: string }[]; down?: boolean; held?: boolean }) {
  const calls: Call[] = [];
  const server = createServer({
    baseUrl: 'http://inlet.test',
    secretKey: 'isk_test',
    fetch: async (input, init) => {
      const path = String(input).replace('http://inlet.test', '');
      calls.push({ method: init?.method ?? 'GET', path, ...(init?.body ? { body: JSON.parse(String(init.body)) as unknown } : {}) });
      if (project.down) return new Response('{"error":{"code":"internal_error","message":"down"}}', { status: 500 });
      if (path === '/v1/projects') return Response.json([{ id: 'prj_1' }]);
      if (path === '/v1/projects/prj_1/email-databases' && (init?.method ?? 'GET') === 'GET') return Response.json(project.databases);
      if (path === '/v1/email-databases/eml_1') return Response.json({ id: 'eml_1', name: 'Harbour mail', hold: project.held ? { label: 'x' } : null });
      if (path === '/v1/email-databases/eml_1/hold') return Response.json({ held: true, waiting: { inDoubt: 2 } });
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
  const listed = async () => (await client.listTools()).tools.map((tool) => tool.name);
  const call = async (name: string, args: Record<string, unknown>) => {
    const answer = (await client.callTool({ name, arguments: args })) as CallToolResult;
    return { isError: answer.isError ?? false, text: answer.content.map((part) => ('text' in part ? part.text : '')).join('\n') };
  };
  return { client, calls, listed, call };
}

describe('the list of email tools (EM-155)', () => {
  it('shows only the two that lead to an email database until the project has one, and decides again at each listing', async () => {
    const project: { databases: { id: string; name: string }[] } = { databases: [] };
    const { listed } = await connect(project);
    const before = await listed();
    expect(before.filter(isEmailTool).sort()).toEqual(['create_email_database', 'list_email_databases']);
    expect(before).toContain('list_config_databases');

    project.databases = [{ id: 'eml_1', name: 'Harbour mail' }];
    const after = await listed();
    expect(after.filter(isEmailTool).sort()).toEqual(expect.arrayContaining(DATABASE_TOOLS));
    // Nothing else moved.
    expect(after.filter((name) => !isEmailTool(name))).toEqual(before.filter((name) => !isEmailTool(name)));

    project.databases = [];
    expect((await listed()).filter(isEmailTool)).toHaveLength(2);
  });

  it('hides nothing when the project cannot be read, and never refuses a call because a tool was not listed', async () => {
    const { listed, call } = await connect({ databases: [], down: true });
    expect((await listed()).filter(isEmailTool).sort()).toEqual(expect.arrayContaining(DATABASE_TOOLS));
    await close?.();
    const again = await connect({ databases: [] });
    expect(await again.listed()).not.toContain('get_email_database');
    expect((await again.call('get_email_database', { emailDatabaseId: 'eml_1' })).text).toContain('Harbour mail');
    expect((await call('get_email_database', { emailDatabaseId: 'eml_1' }).catch(() => ({ isError: true }))).isError).toBe(true);
  });

  it('knows an email tool by its name, and none of another capability', () => {
    for (const name of ['send_email_message', 'list_newsletters', 'get_newsletter_issue', 'set_email_subscription']) expect(isEmailTool(name), name).toBe(true);
    for (const name of ['list_config_databases', 'invite_member', 'get_deletion_impact', 'list_analytics_events']) expect(isEmailTool(name), name).toBe(false);
  });
});

describe('the email database tools', () => {
  const project = { databases: [{ id: 'eml_1', name: 'Harbour mail' }] };

  it('annotates what reads and what deletes (EM-156)', async () => {
    const { client } = await connect(project);
    const tools = new Map((await client.listTools()).tools.map((tool) => [tool.name, tool]));
    for (const name of ['list_email_databases', 'get_email_database', 'list_email_activity']) expect(tools.get(name)?.annotations?.readOnlyHint, name).toBe(true);
    expect(tools.get('delete_email_database')?.annotations?.destructiveHint).toBe(true);
    expect(tools.get('update_email_database')?.annotations?.destructiveHint).toBe(false);
  });

  it('builds each request, and the answer to a creation says to list the tools again', async () => {
    const { calls, call } = await connect(project);
    const created = await call('create_email_database', { projectId: 'prj_1', name: 'Harbour mail', timezone: 'Europe/Paris' });
    expect(created.text).toContain('List the tools again');
    await call('update_email_database', { emailDatabaseId: 'eml_1', retention: { contentDays: 7 }, keySending: false });
    await call('list_email_activity', { emailDatabaseId: 'eml_1', limit: 10, cursor: '42' });
    expect(calls).toEqual([
      { method: 'POST', path: '/v1/projects/prj_1/email-databases', body: { name: 'Harbour mail', timezone: 'Europe/Paris' } },
      { method: 'PATCH', path: '/v1/email-databases/eml_1', body: { retention: { contentDays: 7 }, keySending: false } },
      { method: 'GET', path: '/v1/email-databases/eml_1/activity?limit=10&cursor=42' },
    ]);
    // A key cannot turn key sending on, so the tool does not offer it.
    expect((await call('update_email_database', { emailDatabaseId: 'eml_1', keySending: true })).isError).toBe(true);
  });

  it('says what waits under the hold of a restore, and asks for it then alone', async () => {
    const held = await connect({ ...project, held: true });
    expect((await held.call('get_email_database', { emailDatabaseId: 'eml_1' })).text).toContain('"inDoubt": 2');
    await close?.();
    const { calls, call } = await connect(project);
    await call('get_email_database', { emailDatabaseId: 'eml_1' });
    expect(calls.map(({ path }) => path)).toEqual(['/v1/email-databases/eml_1']);
  });

  it('deletes only when the exact name is echoed (FD-022)', async () => {
    const { calls, call } = await connect(project);
    const refused = await call('delete_email_database', { emailDatabaseId: 'eml_1', confirm: 'Harbor mail' });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain('confirmation_mismatch');
    expect(calls.some((entry) => entry.method === 'DELETE')).toBe(false);
    expect((await call('delete_email_database', { emailDatabaseId: 'eml_1', confirm: 'Harbour mail' })).isError).toBe(false);
    expect(calls.at(-1)).toEqual({ method: 'DELETE', path: '/v1/email-databases/eml_1' });
  });

  it.each([
    ['delete_email_database', { emailDatabaseId: 'eml_1' }, '/v1/email-databases/eml_1'],
    ['delete_project', { projectId: 'prj_1' }, '/v1/projects/prj_1'],
  ])('%s: replies of support that wait are lost only when a person agreed, and the refusal says so', async (name, args, path) => {
    const calls: string[] = [];
    const refused = { error: { code: 'support_replies_pending', message: '2 replies wait to leave by email, and would never be sent. Wait, or pass acceptLosingReplies=true.' } };
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const at = String(input).replace('http://inlet.test', '');
      if ((init?.method ?? 'GET') === 'GET') return Response.json({ name: 'Harbour mail' });
      calls.push(at);
      return at.endsWith('?acceptLosingReplies=true') ? Response.json({ deleted: true }) : Response.json(refused, { status: 409 });
    };
    const server = createServer({ baseUrl: 'http://inlet.test', secretKey: 'isk_test', fetch });
    const client = new Client({ name: 'test', version: '0' });
    const [near, far] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(far), client.connect(near)]);
    const call = async (more: object) => (await client.callTool({ name, arguments: { ...args, confirm: 'Harbour mail', ...more } })) as { isError?: boolean; content: { text: string }[] };
    const first = await call({});
    expect(first.isError).toBe(true);
    expect(first.content[0]!.text).toMatch(/only once they have agreed[^]*support_replies_pending/);
    expect((await call({ acceptLosingReplies: true })).isError ?? false).toBe(false);
    expect(calls).toEqual([path, `${path}?acceptLosingReplies=true`]);
    await client.close();
    await server.close();
  });

  it('routes the shared tools by the eml_ prefix (FD-002)', async () => {
    const { calls, call } = await connect(project);
    await call('list_members', { databaseId: 'eml_1' });
    await call('invite_member', { databaseId: 'eml_1', role: 'viewer' });
    await call('get_deletion_impact', { databaseId: 'eml_1' });
    await call('get_slack_notifications', { databaseId: 'eml_1' });
    expect(calls.map((entry) => entry.path)).toEqual([
      '/v1/email-databases/eml_1/members',
      '/v1/email-databases/eml_1/invitations',
      '/v1/email-databases/eml_1/deletion-impact',
      '/v1/email-databases/eml_1/slack-notifications',
    ]);
  });
});
