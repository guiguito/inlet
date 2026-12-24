import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { ListPromptsRequestSchema, ListToolsRequestSchema, type ListPromptsResult, type ListToolsResult } from '@modelcontextprotocol/sdk/types.js';
import type { InletClient } from './client.js';

/**
 * Email EM-155: a project without an email database is shown only the two tools that lead to one,
 * because the capability nearly doubles the list and a long list costs every agent that never
 * writes an email.
 */
const ALWAYS_LISTED = new Set(['create_email_database', 'list_email_databases']);

/** Every email tool says so in its name (Email PRD 8.3), so a new one needs no entry anywhere. */
export const isEmailTool = (name: string): boolean => /(^|_)(emails?|newsletters?)(_|$)/.test(name);

/**
 * Decides the list each time it is asked for, on stdio as over HTTP: the project may have gained
 * an email database since. `McpServer` computes the list itself, so its handler is wrapped as it
 * is installed; the tools stay registered, and calling one that is not listed answers what the API
 * answers. `tool.disable()` would refuse the call instead, and is one state for a whole server.
 */
export function listEmailToolsOnlyWhereUsed(server: McpServer, client: InletClient): void {
  const install = server.server.setRequestHandler.bind(server.server) as (schema: unknown, handler: (...args: unknown[]) => unknown) => void;
  const shown = ({ name }: { name: string }) => !isEmailTool(name) || ALWAYS_LISTED.has(name);
  const listing = async <Answer>(list: () => unknown, only: (answer: Answer) => Answer): Promise<Answer> => {
    const [answer, used] = await Promise.all([list() as Answer | Promise<Answer>, usesEmail(client)]);
    return used ? answer : only(answer);
  };
  server.server.setRequestHandler = ((schema: unknown, handler: (...args: unknown[]) => unknown) =>
    install(
      schema,
      schema === ListToolsRequestSchema
        ? (...args: unknown[]) => listing<ListToolsResult>(() => handler(...args), (answer) => ({ ...answer, tools: answer.tools.filter(shown) }))
        : // A prompt names the tools to use, so it goes with them.
          schema === ListPromptsRequestSchema
          ? (...args: unknown[]) => listing<ListPromptsResult>(() => handler(...args), (answer) => ({ ...answer, prompts: answer.prompts.filter(shown) }))
          : handler,
    )) as typeof server.server.setRequestHandler;
}

/** Whether the key's one project has an email database. When that cannot be read, nothing is hidden. */
async function usesEmail(client: InletClient): Promise<boolean> {
  try {
    const projects = await client.request<{ id: string }[]>('GET', '/v1/projects');
    for (const { id } of projects) {
      if ((await client.request<unknown[]>('GET', `/v1/projects/${id}/email-databases`)).length > 0) return true;
    }
    return false;
  } catch {
    return true;
  }
}
