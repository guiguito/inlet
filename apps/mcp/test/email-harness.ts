import { afterEach } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { createServer } from '../src/app.js';

/** A client of the tools over an API that answers what a test says, for a project with an email database, `eml_1`. */

type Answer = { status?: number; body: unknown };
let close: (() => Promise<void>) | undefined;
afterEach(() => close?.());

export async function connectEmail(answers: Record<string, Answer | unknown> = {}) {
  const calls: string[] = [];
  const server = createServer({
    baseUrl: 'http://inlet.test',
    secretKey: 'isk_test',
    fetch: async (input, init) => {
      const path = String(input).replace('http://inlet.test', '');
      if (path === '/v1/projects') return Response.json([{ id: 'prj_1' }]);
      if (path === '/v1/projects/prj_1/email-databases') return Response.json([{ id: 'eml_1' }]);
      const call = `${init?.method ?? 'GET'} ${path.replace('/v1/email-databases/eml_1', '…')}`;
      calls.push(`${call}${init?.body ? ` ${String(init.body)}` : ''}`);
      const answer = answers[call] ?? { ok: true };
      const { status = 200, body = answer } = answer as Answer;
      return Response.json(body, { status });
    },
  });
  const client = new Client({ name: 'test', version: '0' });
  const [near, far] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(far), client.connect(near)]);
  close = async () => {
    await client.close();
    await server.close();
  };
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const answer = (await client.callTool({ name, arguments: { emailDatabaseId: 'eml_1', ...args } })) as CallToolResult;
    return { isError: answer.isError ?? false, text: answer.content.map((part) => ('text' in part ? part.text : '')).join('\n') };
  };
  const tools = async () => new Map((await client.listTools()).tools.map((tool) => [tool.name, tool]));
  return { client, calls, call, tools };
}
