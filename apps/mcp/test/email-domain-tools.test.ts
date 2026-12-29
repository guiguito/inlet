import { afterEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { createServer } from '../src/app.js';
import { isEmailTool } from '../src/tool-listing.js';

/** The tools for sending domains (Email PRD 8.3, EM-154, EM-156). */

let close: (() => Promise<void>) | undefined;
afterEach(() => close?.());

async function connect() {
  const calls: string[] = [];
  const server = createServer({
    baseUrl: 'http://inlet.test',
    secretKey: 'isk_test',
    fetch: async (input, init) => {
      const path = String(input).replace('http://inlet.test', '');
      calls.push(`${init?.method ?? 'GET'} ${path.replace('/v1/email-databases/eml_1', '…')}${init?.body ? ` ${String(init.body)}` : ''}`);
      if (path === '/v1/projects') return Response.json([{ id: 'prj_1' }]);
      if (path === '/v1/projects/prj_1/email-databases') return Response.json([{ id: 'eml_1' }]);
      return Response.json({ id: 'edm_1', name: 'mail.example.com', domains: [] });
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

describe('the email domain tools', () => {
  it('say what they do, and offer nothing the matrix keeps for a person', async () => {
    const { client } = await connect();
    const tools = new Map((await client.listTools()).tools.map((tool) => [tool.name, tool.annotations]));
    for (const name of ['list_email_domains', 'inspect_email_domain', 'list_email_receiving_domains']) expect([isEmailTool(name), tools.get(name)?.readOnlyHint], name).toEqual([true, true]);
    for (const name of ['add_email_domain', 'check_email_domain', 'set_email_return_path', 'check_email_receiving_domain']) expect(tools.get(name), name).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: true });
    expect(tools.get('remove_email_domain')).toMatchObject({ destructiveHint: true });
    // The provider first, then the record, and no word of the provider before it answered.
    const receiving = (await client.listTools()).tools.find(({ name }) => name === 'list_email_receiving_domains')!.description!;
    expect(receiving.indexOf('the mail provider takes it')).toBeGreaterThan(0);
    expect(receiving.indexOf('`record` is what')).toBeGreaterThan(receiving.indexOf('the mail provider takes it'));
    expect(receiving).toMatch(/`problemsReadAt` is null/);
    expect([...tools.keys()].filter((name) => /link_domain|resume_email_domain|(add|remove|delete|set_up)_email_receiving/.test(name))).toEqual([]);
  });

  it('make the requests of the API, and remove a domain only under its name', async () => {
    const { calls, call } = await connect();
    await call('list_email_domains');
    await call('list_email_domains', { connectionId: 'ecn_1' });
    await call('add_email_domain', { connectionId: 'ecn_1', domain: 'mail.example.com' });
    await call('check_email_domain', { domainId: 'edm_1' });
    for (const host of ['bounce.mail.example.com', null]) await call('set_email_return_path', { domainId: 'edm_1', host });
    await call('inspect_email_domain', { domain: 'example.org', selectors: ['s1'] });
    expect(calls.splice(0)).toEqual(['GET …/domains', 'GET …/link-domain', 'GET …/domains?connectionId=ecn_1', 'GET …/link-domain', 'GET …/connections/ecn_1/domains', 'POST …/domains {"connectionId":"ecn_1","domain":"mail.example.com"}', 'POST …/domains/edm_1/check', 'PUT …/domains/edm_1/return-path {"host":"bounce.mail.example.com"}', 'PUT …/domains/edm_1/return-path {"host":null}', 'POST …/inspect-domain {"domain":"example.org","selectors":["s1"]}']);
    expect((await call('remove_email_domain', { domainId: 'edm_1', confirm: 'example.com' })).isError).toBe(true);
    expect(calls.splice(0)).toEqual(['GET …/domains/edm_1']);
    await call('remove_email_domain', { domainId: 'edm_1', confirm: 'mail.example.com' });
    expect(calls).toEqual(['GET …/domains/edm_1', 'DELETE …/domains/edm_1']);
    await call('list_email_receiving_domains');
    await call('check_email_receiving_domain', { receivingDomainId: 'rcd_1' });
    expect(calls.slice(-2)).toEqual(['GET …/receiving-domains', 'POST …/receiving-domains/rcd_1/check']);
    await call('lift_email_suppression', { address: 'a@example.com', reason: 'complaint', confirm: 'a@example.com', atProvider: true });
    expect(calls.at(-1)).toBe('POST …/suppressions/remove {"address":"a@example.com","reason":"complaint","confirm":"a@example.com","atProvider":true}');
  });
});
